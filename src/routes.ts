/**
 * REST API routes for the code-server plugin.
 *
 * Prefix: /api/code-server
 *
 * Routes:
 *   GET  /status   — Current code-server status
 *   POST /install  — Install code-server (async)
 *   POST /start    — Start code-server with optional workspace path
 *   POST /stop     — Stop code-server
 *   POST /restart  — Restart with optional new workspace path
 *
 * Built on `RoutesBuilder` from `@vibecontrols/plugin-sdk/routes` —
 * concerns like prefix, error handler, and logging fold through the SDK.
 */

import { homedir } from "node:os";

import type { Elysia } from "elysia";

import { RoutesBuilder } from "@vibecontrols/plugin-sdk/routes";
import type { HostServices } from "@vibecontrols/plugin-sdk/contract";

import type { AgentStorageProvider, StartBody, RestartBody } from "./types.js";
import {
  checkInstallation,
  installCodeServer,
  getBinaryPath,
  isWindowsPlatform,
  WINDOWS_UNSUPPORTED_MESSAGE,
} from "./lib/installer.js";
import {
  startCodeServer,
  stopCodeServer,
  getStatus as getProcessStatus,
} from "./lib/process.js";

// Module-level install state
let isInstalling = false;
let installError: string | null = null;

export interface CodeServerRoutesOptions {
  /** Overrides `process.platform`. Tests only. */
  platform?: NodeJS.Platform;
  /** Overrides installation check. Tests only. */
  checkInstall?: typeof checkInstallation;
  /** Overrides binary lookup. Tests only. */
  getBin?: typeof getBinaryPath;
  /** Overrides installer execution. Tests only. */
  install?: typeof installCodeServer;
}

export function createCodeServerRoutes(
  hostServices: HostServices,
  options: CodeServerRoutesOptions = {},
): Elysia {
  // Storage is required for installer state — narrow via a structural cast.
  const storage = hostServices.storage as unknown as AgentStorageProvider;
  const platform = options.platform ?? process.platform;
  const checkInstall = options.checkInstall ?? checkInstallation;
  const getBin = options.getBin ?? getBinaryPath;
  const runInstall = options.install ?? installCodeServer;

  const app = new RoutesBuilder("code-server", hostServices)
    .withPrefix("/api/code-server")
    .withErrorHandler()
    .build();

  const wired = app

    // GET /api/code-server/status
    .get("/status", async () => {
      const installInfo = await checkInstall(storage);
      const processStatus = getProcessStatus();
      const unsupportedWindows =
        !installInfo.installed && isWindowsPlatform(platform);

      return {
        installed: installInfo.installed,
        installing: isInstalling,
        running: processStatus.running,
        supported: !unsupportedWindows,
        pid: processStatus.pid,
        port: processStatus.port,
        workspacePath: processStatus.workspacePath,
        version: installInfo.version,
        error:
          installError ||
          processStatus.error ||
          (unsupportedWindows ? WINDOWS_UNSUPPORTED_MESSAGE : undefined),
      };
    })

    // POST /api/code-server/install
    .post("/install", async ({ set }) => {
      if (isInstalling) {
        set.status = 409;
        return { error: "Installation already in progress" };
      }

      // Check if already installed
      const check = await checkInstall(storage);
      if (check.installed) {
        return {
          message: "code-server is already installed",
          version: check.version,
          binaryPath: check.binaryPath,
        };
      }

      // Fail immediately on Windows with a clear explanation and alternatives
      // instead of returning 200 "Installation started" and failing in the
      // background (BOFF-33850).
      if (isWindowsPlatform(platform)) {
        installError = WINDOWS_UNSUPPORTED_MESSAGE;
        set.status = 400;
        return {
          error: WINDOWS_UNSUPPORTED_MESSAGE,
          code: "UNSUPPORTED_PLATFORM",
        };
      }

      // Start async installation
      isInstalling = true;
      installError = null;

      // Fire and forget — caller polls /status
      void (async () => {
        try {
          const result = await runInstall(storage, undefined, platform);
          if (!result.success) {
            installError = result.error || "Installation failed";
          }
        } catch (err) {
          installError =
            err instanceof Error ? err.message : "Installation failed";
        } finally {
          isInstalling = false;
        }
      })();

      return {
        message: "Installation started — poll GET /api/code-server/status",
      };
    })

    // POST /api/code-server/start
    .post("/start", async ({ body, set }) => {
      const { workspacePath, port } = (body as StartBody) || {};

      // Ensure installed
      const binaryPath = await getBin(storage);
      if (!binaryPath) {
        set.status = 400;
        if (isWindowsPlatform(platform)) {
          return {
            error: WINDOWS_UNSUPPORTED_MESSAGE,
            code: "UNSUPPORTED_PLATFORM",
          };
        }
        return {
          error:
            "code-server is not installed. Run `vibe code-server install` (or POST /api/code-server/install) first.",
        };
      }

      try {
        const result = await startCodeServer(binaryPath, {
          workspacePath,
          port,
        });
        return {
          message: "code-server started",
          pid: result.pid,
          port: result.port,
          workspacePath: workspacePath || homedir(),
        };
      } catch (err) {
        set.status = 500;
        return {
          error: err instanceof Error ? err.message : "Failed to start",
        };
      }
    })

    // POST /api/code-server/stop
    .post("/stop", async () => {
      await stopCodeServer();
      return { message: "code-server stopped" };
    })

    // POST /api/code-server/restart
    .post("/restart", async ({ body, set }) => {
      const { workspacePath } = (body as RestartBody) || {};

      const binaryPath = await getBin(storage);
      if (!binaryPath) {
        set.status = 400;
        if (isWindowsPlatform(platform)) {
          return {
            error: WINDOWS_UNSUPPORTED_MESSAGE,
            code: "UNSUPPORTED_PLATFORM",
          };
        }
        return { error: "code-server is not installed" };
      }

      await stopCodeServer();

      try {
        const result = await startCodeServer(binaryPath, { workspacePath });
        return {
          message: "code-server restarted",
          pid: result.pid,
          port: result.port,
          workspacePath: workspacePath || homedir(),
        };
      } catch (err) {
        set.status = 500;
        return {
          error: err instanceof Error ? err.message : "Failed to restart",
        };
      }
    })

    // GET /api/code-server/prereqs/status
    .get("/prereqs/status", async () => {
      const check = await checkInstall(storage);
      if (check.installed) {
        return { satisfied: true, missing: [] };
      }
      if (isWindowsPlatform(platform)) {
        return {
          satisfied: false,
          missing: [
            {
              name: "code-server",
              kind: "manual" as const,
              requiresSudo: false,
              description: WINDOWS_UNSUPPORTED_MESSAGE,
              detected: "code-server is not supported natively on Windows",
            },
          ],
        };
      }
      return {
        satisfied: false,
        missing: [
          {
            name: "code-server",
            kind: "binary" as const,
            requiresSudo: false,
            description:
              "Browser-based VS Code (code-server). Install via `vibe code-server install` or https://code-server.dev/install.sh.",
            detected: "code-server binary not found",
          },
        ],
      };
    })

    // POST /api/code-server/prereqs/install
    .post("/prereqs/install", async () => {
      const check = await checkInstall(storage);
      if (check.installed) {
        return { ok: true, installed: [], pendingSudo: [], errors: [] };
      }
      if (isWindowsPlatform(platform)) {
        return {
          ok: false,
          installed: [],
          pendingSudo: [],
          errors: [
            {
              name: "code-server",
              message: WINDOWS_UNSUPPORTED_MESSAGE,
            },
          ],
        };
      }
      const result = await runInstall(storage, undefined, platform);
      if (result.success) {
        return {
          ok: true,
          installed: ["code-server"],
          pendingSudo: [],
          errors: [],
        };
      }
      return {
        ok: false,
        installed: [],
        pendingSudo: [],
        errors: [
          {
            name: "code-server",
            message: result.error ?? "code-server installation failed",
          },
        ],
      };
    })

    // POST /api/code-server/prereqs/uninstall
    .post("/prereqs/uninstall", () => ({ ok: true }));

  return wired as unknown as Elysia;
}
