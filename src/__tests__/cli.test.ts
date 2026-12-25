/**
 * BOFF-33909: `vibe code-server` reaches the agent it is pointed at, with
 * that agent's key, on the profile-scoped path, and says what to do on
 * failure (it used to call localhost:3005 with an unset key: Unauthorized).
 */
import { describe, expect, it, mock } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Command } from "commander";
import type { HostServices } from "@vibecontrols/plugin-sdk";

import { codeServerRequest, createPlugin } from "../index.js";

interface Seen {
  url: string;
  init: RequestInit;
}

function recorder(
  status: number,
  body: string,
): { fetchImpl: typeof fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const fetchImpl = mock((url: string, init: RequestInit) => {
    seen.push({ url, init });
    return Promise.resolve(new Response(body, { status }));
  }) as unknown as typeof fetch;
  return { fetchImpl, seen };
}

// Only the two host services the agent client reads.
const host = {
  getAgentBaseUrl: () => "http://localhost:3205",
  getConfig: async (key: string) =>
    key === "static-api-key:http://localhost:3205" ? "key-3205" : undefined,
} as unknown as HostServices;

function withCleanEnv<T>(fn: () => Promise<T>): Promise<T> {
  const env = process.env;
  process.env = { ...env };
  for (const k of [
    "AGENT_API_KEY",
    "X_AGENT_API_KEY",
    "AGENT_BASE_URL",
    "AGENT_URL",
    "VIBE_AGENT_URL",
    "VIBECONTROLS_PROFILE",
  ]) {
    delete process.env[k];
  }
  return fn().finally(() => {
    process.env = env;
  });
}

describe("codeServerRequest", () => {
  it("uses the host's agent and its key on the profile path", async () => {
    await withCleanEnv(async () => {
      const { fetchImpl, seen } = recorder(200, '{"installed":true}');
      const data = await codeServerRequest<{ installed: boolean }>(
        host,
        {},
        "GET",
        "/status",
        undefined,
        fetchImpl,
      );
      expect(data.installed).toBe(true);
      expect(seen[0]?.url).toBe(
        "http://localhost:3205/api/profiles/default/code-server/status",
      );
      expect(seen[0]?.init.headers).toEqual({ "x-agent-api-key": "key-3205" });
    });
  });

  it("--agent-url wins and a body is sent as JSON", async () => {
    await withCleanEnv(async () => {
      const { fetchImpl, seen } = recorder(200, '{"ok":true}');
      await codeServerRequest(
        host,
        { agentUrl: "http://localhost:3305" },
        "POST",
        "/start",
        { port: 8080 },
        fetchImpl,
      );
      expect(seen[0]?.url).toBe(
        "http://localhost:3305/api/profiles/default/code-server/start",
      );
      expect(seen[0]?.init.body).toBe('{"port":8080}');
    });
  });

  it("says how to sign in when the agent refuses the key", async () => {
    const { fetchImpl } = recorder(401, '{"error":"Unauthorized"}');
    await expect(
      codeServerRequest(host, {}, "GET", "/status", undefined, fetchImpl),
    ).rejects.toThrow("vibe key show --show-secret");
  });

  it("says how to install the plugin when the agent has no route", async () => {
    const { fetchImpl } = recorder(404, "");
    await expect(
      codeServerRequest(host, {}, "GET", "/status", undefined, fetchImpl),
    ).rejects.toThrow(
      "vibe plugin install @vibecontrols/vibe-plugin-tool-code-server",
    );
  });

  it("shows the agent's own error", async () => {
    const { fetchImpl } = recorder(
      500,
      '{"error":"code-server not installed"}',
    );
    await expect(
      codeServerRequest(host, {}, "POST", "/start", {}, fetchImpl),
    ).rejects.toThrow(
      "POST /code-server/start failed (500): code-server not installed",
    );
  });
});

describe("vibe code-server commands", () => {
  it("every command accepts --agent-url and start checks --port", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "vibe-cs-cli-"));
    try {
      const plugin = createPlugin({ name: "default", dataDir });
      const program = new Command();
      program.exitOverride();
      plugin.onCliSetup?.(program, host);
      const cs = program.commands.find((c) => c.name() === "code-server");
      expect(cs).toBeDefined();
      const names = cs?.commands.map((c) => c.name()) ?? [];
      expect(names).toEqual(["status", "install", "start", "stop", "restart"]);
      for (const sub of cs?.commands ?? []) {
        expect(sub.options.map((o) => o.long)).toContain("--agent-url");
      }
      await expect(
        program.parseAsync(["code-server", "start", "--port", "99999"], {
          from: "user",
        }),
      ).rejects.toThrow("--port must be a number from 1 to 65535");
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
