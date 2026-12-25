/**
 * @vibecontrols/vibe-plugin-tool-code-server
 *
 * Browser-based VS Code via code-server — reverse-proxied through the
 * VibeControls agent. Manages code-server lifecycle (install, start, stop)
 * and proxies all traffic at /code-server/* with session cookie auth.
 *
 * Registers:
 *   - Elysia routes: /api/code-server/*  (REST API)
 *   - Proxy routes:  /code-server/*      (reverse proxy to code-server)
 *   - CLI command:   vibe code-server {status,install,start,stop,restart}
 *
 * Migrated to consume `@vibecontrols/plugin-sdk` for the contract,
 * lifecycle, telemetry, CLI multimode, and redaction helpers.
 */

import { readFileSync } from "node:fs";
import type { Command } from "commander";

import {
  createLifecycleHooks,
  pickOutputMode,
  redact,
  runMultimode,
  maybePrintJson,
  TelemetryEmitter,
  type HostServices,
  type OutputFlags,
  type ProfileContext,
  type VibePlugin,
  type VibePluginFactory,
} from "@vibecontrols/plugin-sdk";

import {
  agentRequest,
  resolveAgentTarget,
  type TargetFlags,
} from "@vibecontrols/plugin-sdk/agent-client";

import type { CodeServerStatus } from "./types.js";
import { getRunningPort, stopCodeServer } from "./lib/process.js";
import { interactiveDetail } from "./utils/interactive.js";

export type {
  CodeServerConfig,
  CodeServerStatus,
  StartBody,
  RestartBody,
} from "./types.js";

/**
 * Local extension of the SDK contract — agrees additive fields the host
 * agent reads from the registry (`publicPaths` allowlist) that the SDK
 * contract leaves to the host implementation.
 */
type CodeServerVibePlugin = Omit<VibePlugin, "prerequisites"> & {
  publicPaths?: string[];
  prerequisites?: Array<{
    name: string;
    kind: "binary" | "npm" | "pip" | "cargo" | "manual";
    requiresSudo: boolean;
    description?: string;
  }>;
};

/**
 * Host methods this plugin consumes that the SDK's `HostServices` contract
 * leaves to the host implementation (so they're optional here). Extracted as a
 * named type so the casts below are self-documenting and easy to extend when
 * the host grows more optional methods — or to drop once the SDK ships them.
 */
type CodeServerHostServices = HostServices & {
  validateApiKey?: (key: string) => boolean;
  setCodeServerSessionValidator?: (fn: (token: string) => boolean) => void;
};

// ---------------------------------------------------------------------------
// CLI helpers
// ---------------------------------------------------------------------------

const PLUGIN_PACKAGE = "@vibecontrols/vibe-plugin-tool-code-server";

const AGENT_URL_FLAG = "--agent-url <url>";
const AGENT_URL_HELP =
  "Agent to talk to (default: the agent this CLI targets, else http://localhost:3005)";

/**
 * One call to the agent's code-server API for a CLI command (BOFF-33909).
 * The commands used to call http://localhost:3005 with VIBE_AGENT_API_KEY,
 * which the agent never sets, so `vibe code-server status` answered
 * Unauthorized and an agent on another port was unreachable. The plugin
 * SDK's agent client resolves the agent (`--agent-url`, the environment,
 * the host CLI), its key and the profile-scoped path, and its errors say
 * what to do next.
 */
export async function codeServerRequest<T>(
  hostServices: HostServices | undefined,
  flags: TargetFlags,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
  fetchImpl?: typeof fetch,
): Promise<T> {
  const target = await resolveAgentTarget(flags, hostServices);
  return agentRequest<T>(target, method, `/code-server${path}`, body, {
    pluginPackage: PLUGIN_PACKAGE,
    fetchImpl,
  });
}

// ---------------------------------------------------------------------------
// Plugin definition
// ---------------------------------------------------------------------------

const PLUGIN_NAME = "code-server";
function readPackageVersion(): string {
  try {
    const pkgPath = new URL("../package.json", import.meta.url);
    const parsed = JSON.parse(readFileSync(pkgPath, "utf-8")) as {
      version?: unknown;
    };
    if (typeof parsed.version === "string" && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    /* fallback below if package.json is unavailable */
  }
  return "0.0.0";
}

const PLUGIN_VERSION = readPackageVersion();

export const createPlugin: VibePluginFactory = (
  _ctx: ProfileContext,
): VibePlugin => {
  // Per-profile captured API key (fallback for hosts without live validateApiKey)
  let agentApiKey: string | null = null;
  const lifecycle = createLifecycleHooks({
    name: PLUGIN_NAME,
    telemetryEventName: "tool.ready",
    onInit: (hostServices: HostServices) => {
      const telemetry = new TelemetryEmitter(
        PLUGIN_NAME,
        PLUGIN_VERSION,
        hostServices,
      );
      telemetry.emitEvent("tool.ready", { provider: "code-server" });
    },
  });

  const plugin: CodeServerVibePlugin = {
    capabilities: {
      storage: "rw",
      subprocess: true,
      audit: true,
      telemetry: true,
    },
    name: PLUGIN_NAME,
    version: PLUGIN_VERSION,
    description:
      "Browser-based VS Code via code-server — reverse-proxied through the agent",
    tags: ["backend", "cli"],
    cliCommand: "code-server",
    apiPrefix: "/api/code-server",
    publicPaths: ["/code-server/"],
    prerequisites: [
      {
        name: "code-server",
        kind: "binary",
        requiresSudo: false,
        description:
          "Browser-based VS Code (code-server) on Linux/macOS/WSL; unsupported natively on Windows",
      },
    ],

    async onServerStart(app: unknown, hostServices: HostServices) {
      await lifecycle.onServerStart(app, hostServices);

      // The host agent passes a real Elysia instance.
      const elysiaApp = app as {
        use: (plugin: unknown) => unknown;
        decorator?: { apiKey?: string };
      };

      // Register REST API routes
      const { createCodeServerRoutes } = await import("./routes.js");
      elysiaApp.use(createCodeServerRoutes(hostServices));

      // Snapshot the API key from the app's decorator — used only as a
      // fallback for hosts that don't expose a live validator (below).
      try {
        agentApiKey = elysiaApp.decorator?.apiKey ?? null;
      } catch {
        agentApiKey = process.env.AGENT_API_KEY ?? null;
      }

      // Prefer the host's LIVE key validator. The agent rotates its API key
      // at finalize (bindApiKey), so the snapshot captured here goes stale and
      // would 401 the *current* valid key — which is exactly what broke the
      // editor proxy. `validateApiKey` is optional on older hosts, so fall
      // back to the captured key when it's absent.
      const liveValidate = (hostServices as CodeServerHostServices)
        .validateApiKey;
      const validateKey = (key: string): boolean => {
        if (typeof liveValidate === "function") return liveValidate(key);
        return !!agentApiKey && key === agentApiKey;
      };

      // Mount reverse proxy at /code-server/*
      const { createCodeServerProxy, validateSessionToken } =
        await import("./lib/proxy.js");
      elysiaApp.use(createCodeServerProxy(() => getRunningPort(), validateKey));

      // The editor opens its own WebSockets (management/renderer) that carry
      // the proxy's session cookie, not the api key. The agent's WS bridge
      // can't see this plugin's session store, so register the validator with
      // it — otherwise the workbench WS handshake times out.
      (hostServices as CodeServerHostServices).setCodeServerSessionValidator?.(
        validateSessionToken,
      );

      // Best-effort: ensure the code-server BINARY is present so the editor is
      // usable as soon as the plugin loads. The npm package ships only the
      // agent-side proxy/lifecycle glue — not the ~100MB code-server binary —
      // so a fresh agent that just installed this plugin (e.g. via the first-run
      // `editor` ability) would otherwise report `installed: false` and the FE
      // "Open Editor" action would fail. Fire-and-forget so it never blocks
      // agent boot, guarded so it only runs when the binary is genuinely
      // missing, and failure-tolerant: hosts without a standalone build for
      // their libc (e.g. Alpine/musl) just log and the operator can retry via
      // `vibe code-server install` or the Plugins tab.
      void (async () => {
        try {
          const storage =
            hostServices.storage as unknown as import("./types.js").AgentStorageProvider;
          const {
            checkInstallation,
            installCodeServer,
            isWindowsPlatform,
            WINDOWS_UNSUPPORTED_MESSAGE,
          } = await import("./lib/installer.js");
          const status = await checkInstallation(storage);
          if (status.installed) return;
          if (isWindowsPlatform()) {
            process.stderr.write(
              `  Plugin 'code-server': ${WINDOWS_UNSUPPORTED_MESSAGE}\n`,
            );
            return;
          }
          process.stdout.write(
            "  Plugin 'code-server': binary not found — installing in the background...\n",
          );
          const result = await installCodeServer(storage);
          if (result.success) {
            process.stdout.write(
              `  Plugin 'code-server': binary installed at ${result.binaryPath}\n`,
            );
          } else {
            process.stderr.write(
              `  Plugin 'code-server': binary auto-install skipped (${result.error ?? "unknown error"}). Retry with 'vibe code-server install'.\n`,
            );
          }
        } catch (err) {
          process.stderr.write(
            `  Plugin 'code-server': binary auto-install error: ${err instanceof Error ? err.message : String(err)}\n`,
          );
        }
      })();

      process.stdout.write(
        "  Plugin 'code-server' registered routes: /api/code-server, /code-server\n",
      );
    },

    async onServerStop() {
      await stopCodeServer();
      process.stdout.write("  Plugin 'code-server' stopped\n");
    },

    // `vibe nuke` runs this before the plugin is uninstalled: stop the
    // long-running code-server process this plugin spawned so it never
    // outlives the agent. The agent names no provider — this knowledge
    // lives here. User config under code-server's own dirs is left intact.
    async onNuke(_hostServices, ctx) {
      if (ctx.dryRun) return { reaped: ["code-server process"] };
      await stopCodeServer();
      return { reaped: ["code-server process"] };
    },

    onCliSetup(programArg: unknown, cliHost?: HostServices) {
      const program = programArg as Command;
      const call = <T>(
        flags: TargetFlags,
        method: "GET" | "POST",
        path: string,
        body?: unknown,
      ) => codeServerRequest<T>(cliHost, flags, method, path, body);
      const cs = program
        .command("code-server")
        .description("Browser-based VS Code via code-server");

      // vibe code-server status
      cs.command("status")
        .description("Show code-server status")
        .option("--json", "Emit JSON")
        .option("--plain", "Force plain text output")
        .option(AGENT_URL_FLAG, AGENT_URL_HELP)
        .action(async (opts: OutputFlags & TargetFlags) => {
          await runMultimode<CodeServerStatus>({
            mode: pickOutputMode(opts),
            fetchData: () => call<CodeServerStatus>(opts, "GET", "/status"),
            plain: (data) => {
              process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
            },
            interactive: async (data) => {
              await interactiveDetail({
                title: "code-server — status",
                body: JSON.stringify(data, null, 2),
              });
            },
            json: (data) => redact(data),
          });
        });

      // vibe code-server install
      cs.command("install")
        .description("Install code-server on this machine")
        .option("--json", "Emit JSON")
        .option(AGENT_URL_FLAG, AGENT_URL_HELP)
        .action(async (opts: OutputFlags & TargetFlags) => {
          if (!opts.json) process.stdout.write("Installing code-server...\n");
          const data = await call<unknown>(opts, "POST", "/install");
          if (
            maybePrintJson(opts, { ok: true, action: "install", result: data })
          )
            return;
          process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
        });

      // vibe code-server start [--path <dir>] [--port <port>]
      cs.command("start")
        .description("Start code-server")
        .option("--path <dir>", "Workspace directory to open")
        .option("--port <port>", "Port to bind to")
        .option("--json", "Emit JSON")
        .option(AGENT_URL_FLAG, AGENT_URL_HELP)
        .action(
          async (
            opts: { path?: string; port?: string } & OutputFlags & TargetFlags,
          ) => {
            const body: Record<string, unknown> = {};
            if (opts.path) body.workspacePath = opts.path;
            if (opts.port) {
              const port = Number.parseInt(opts.port, 10);
              if (!Number.isInteger(port) || port < 1 || port > 65535) {
                throw new Error(
                  `--port must be a number from 1 to 65535, got '${opts.port}'.`,
                );
              }
              body.port = port;
            }
            const data = await call<unknown>(opts, "POST", "/start", body);
            if (
              maybePrintJson(opts, { ok: true, action: "start", result: data })
            )
              return;
            process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
          },
        );

      // vibe code-server stop
      cs.command("stop")
        .description("Stop code-server")
        .option("--json", "Emit JSON")
        .option(AGENT_URL_FLAG, AGENT_URL_HELP)
        .action(async (opts: OutputFlags & TargetFlags) => {
          const data = await call<unknown>(opts, "POST", "/stop");
          if (maybePrintJson(opts, { ok: true, action: "stop", result: data }))
            return;
          process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
        });

      // vibe code-server restart [--path <dir>]
      cs.command("restart")
        .description("Restart code-server with optional new workspace")
        .option("--path <dir>", "New workspace directory")
        .option("--json", "Emit JSON")
        .option(AGENT_URL_FLAG, AGENT_URL_HELP)
        .action(async (opts: { path?: string } & OutputFlags & TargetFlags) => {
          const body: Record<string, unknown> = {};
          if (opts.path) body.workspacePath = opts.path;
          const data = await call<unknown>(opts, "POST", "/restart", body);
          if (
            maybePrintJson(opts, { ok: true, action: "restart", result: data })
          )
            return;
          process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
        });
    },
  };

  return plugin;
};

export {
  isWindowsPlatform,
  WINDOWS_UNSUPPORTED_MESSAGE,
} from "./lib/installer.js";
export {
  createCodeServerRoutes,
  type CodeServerRoutesOptions,
} from "./routes.js";

export default createPlugin;
