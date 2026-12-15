import assert from "node:assert/strict";
import test from "node:test";
import { WebMCPToolRegistry } from "../src/webmcp-runtime.js";

test("console.logout is always-on and swaps the console for only sign-in tools", async () => {
  const tools = new Map();
  globalThis.document = {
    modelContext: {
      async registerTool(tool, { signal }) {
        if (tools.has(tool.name)) throw new DOMException("Duplicate", "InvalidStateError");
        tools.set(tool.name, tool);
        signal.addEventListener("abort", () => tools.delete(tool.name));
      },
      waitForToolsUntil() {}
    }
  };

  let authenticated = true;
  let registry;
  const logoutHandler = async () => {
    authenticated = false;
    await registry.unregisterAll();
    return { ok: true, signed_in: false };
  };

  registry = new WebMCPToolRegistry({
    getPage: () => "users",
    setPage() {},
    getEnvironments: () => [],
    setEnvironment() {},
    toolHandlers: {},
    signoutToolHandlers: {
        ciba_login: async () => ({ ok: true, request_id: "fresh-request" })
    },
    logoutHandler,
    isAuthenticated: () => authenticated,
    onRegisteredSetChange() {}
  });
  registry.initialize();
  await registry.registerAll();

  assert.ok(tools.has("console.logout"), "the tool must be available while signed in");
  assert.ok(tools.has("env.list"));

  const result = await registry.executeTool("console.logout");
  assert.deepEqual(result, { ok: true, signed_in: false });
  assert.deepEqual([...tools.keys()].sort(), ["auth_status", "ciba_login"]);
  assert.equal(tools.has("env.list"), false, "console tools must be unregistered after logout");

  const login = await registry.executeTool("ciba_login", { email: "admin@example.com" });
  assert.equal(login.ok, true, "a fresh sign-in must be available immediately after logout");
});
