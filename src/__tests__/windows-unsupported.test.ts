import { describe, expect, test } from "bun:test";
import type { HostServices } from "@vibecontrols/plugin-sdk/contract";

import {
  createCodeServerRoutes,
  WINDOWS_UNSUPPORTED_MESSAGE,
} from "../index.js";
import { installCodeServer } from "../lib/installer.js";
import type { AgentStorageProvider } from "../types.js";

function memoryStorage(): AgentStorageProvider {
  const store = new Map<string, string>();
  return {
    get: async (ns, key) => store.get(`${ns}:${key}`) ?? null,
    set: async (ns, key, val) => {
      store.set(`${ns}:${key}`, val);
    },
    delete: async (ns, key) => store.delete(`${ns}:${key}`),
  };
}

function fakeHostServices(): HostServices {
  return {
    storage: memoryStorage() as unknown as HostServices["storage"],
    logger: {
      info() {},
      warn() {},
      error() {},
      debug() {},
    },
  };
}

describe("code-server Windows unsupported handling (BOFF-33850)", () => {
  test("installCodeServer on win32 explains Windows is unsupported and suggests WSL/Linux/macOS or local VS Code", async () => {
    const result = await installCodeServer(memoryStorage(), undefined, "win32");
    expect(result.success).toBe(false);
    expect(result.binaryPath).toBeNull();
    expect(result.error).toBe(WINDOWS_UNSUPPORTED_MESSAGE);
    expect(result.error).toContain("unsupported on Windows");
    expect(result.error).toContain("WSL");
    expect(result.error).toContain("Linux");
    expect(result.error).toContain("macOS");
    expect(result.error).toContain("local VS Code");
    expect(result.error).not.toContain("github.com/coder/code-server/releases");
  });

  test("GET /status, POST /install, POST /start, POST /restart return clear Windows explanation", async () => {
    const app = createCodeServerRoutes(fakeHostServices(), {
      platform: "win32",
      checkInstall: async () => ({
        installed: false,
        version: null,
        binaryPath: null,
      }),
      getBin: async () => null,
    });

    const statusRes = await app.handle(
      new Request("http://agent.local/api/code-server/status"),
    );
    expect(statusRes.status).toBe(200);
    const statusBody = (await statusRes.json()) as {
      installed: boolean;
      supported: boolean;
      error?: string;
    };
    expect(statusBody.installed).toBe(false);
    expect(statusBody.supported).toBe(false);
    expect(statusBody.error).toBe(WINDOWS_UNSUPPORTED_MESSAGE);

    const installRes = await app.handle(
      new Request("http://agent.local/api/code-server/install", {
        method: "POST",
      }),
    );
    expect(installRes.status).toBe(400);
    expect(await installRes.json()).toEqual({
      error: WINDOWS_UNSUPPORTED_MESSAGE,
      code: "UNSUPPORTED_PLATFORM",
    });

    const startRes = await app.handle(
      new Request("http://agent.local/api/code-server/start", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      }),
    );
    expect(startRes.status).toBe(400);
    expect(await startRes.json()).toEqual({
      error: WINDOWS_UNSUPPORTED_MESSAGE,
      code: "UNSUPPORTED_PLATFORM",
    });

    const restartRes = await app.handle(
      new Request("http://agent.local/api/code-server/restart", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      }),
    );
    expect(restartRes.status).toBe(400);
    expect(await restartRes.json()).toEqual({
      error: WINDOWS_UNSUPPORTED_MESSAGE,
      code: "UNSUPPORTED_PLATFORM",
    });
  });

  test("prereqs routes on win32 report unsatisfied with clear Windows guidance", async () => {
    const app = createCodeServerRoutes(fakeHostServices(), {
      platform: "win32",
      checkInstall: async () => ({
        installed: false,
        version: null,
        binaryPath: null,
      }),
    });

    const statusRes = await app.handle(
      new Request("http://agent.local/api/code-server/prereqs/status"),
    );
    expect(statusRes.status).toBe(200);
    const statusBody = (await statusRes.json()) as {
      satisfied: boolean;
      missing: Array<{ name: string; description?: string }>;
    };
    expect(statusBody.satisfied).toBe(false);
    expect(statusBody.missing[0]?.name).toBe("code-server");
    expect(statusBody.missing[0]?.description).toBe(
      WINDOWS_UNSUPPORTED_MESSAGE,
    );

    const installRes = await app.handle(
      new Request("http://agent.local/api/code-server/prereqs/install", {
        method: "POST",
      }),
    );
    expect(installRes.status).toBe(200);
    expect(await installRes.json()).toEqual({
      ok: false,
      installed: [],
      pendingSudo: [],
      errors: [
        {
          name: "code-server",
          message: WINDOWS_UNSUPPORTED_MESSAGE,
        },
      ],
    });

    const uninstallRes = await app.handle(
      new Request("http://agent.local/api/code-server/prereqs/uninstall", {
        method: "POST",
      }),
    );
    expect(uninstallRes.status).toBe(200);
    expect(await uninstallRes.json()).toEqual({ ok: true });
  });
});
