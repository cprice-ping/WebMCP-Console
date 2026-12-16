import assert from "node:assert/strict";
import test from "node:test";
import { WebMCPToolRegistry } from "../src/webmcp-runtime.js";

function installModelContext() {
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
  return tools;
}

function createRegistry({ tools, authenticated, handlers = {} }) {
  let page = "users";
  const registry = new WebMCPToolRegistry({
    getPage: () => page,
    setPage: (next) => {
      page = next;
    },
    getEnvironments: () => [],
    setEnvironment() {},
    toolHandlers: handlers,
    signoutToolHandlers: {
      ciba_login: async () => ({ ok: true }),
      auth_status: async () => ({ signed_in: false })
    },
    logoutHandler: async () => ({ ok: true, signed_in: false }),
    isAuthenticated: () => authenticated.value,
    onRegisteredSetChange() {}
  });
  registry.initialize();
  return { registry, tools };
}

test("signed-in tools include always-on and page-scoped tools, and page changes swap the scoped set", async () => {
  const tools = installModelContext();
  const authenticated = { value: true };
  const { registry } = createRegistry({ tools, authenticated });
  await registry.registerAll();

  assert.ok(tools.has("console.open_page"));
  assert.ok(tools.has("env.list"));
  assert.ok(tools.has("user.search"));
  assert.equal(tools.has("app.search"), false);

  const opened = await registry.executeTool("console.open_page", { page: "applications" });
  assert.equal(opened.ok, true);
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.ok(tools.has("app.search"));
  assert.equal(tools.has("user.search"), false, "previous page's tools must be unregistered");
  assert.ok(tools.has("console.open_page"), "always-on tools survive page navigation");

  const scoped = await registry.executeTool("user.search", {});
  assert.equal(scoped.ok, false);
  assert.match(scoped.error, /scoped to the Users page/);
});

test("syncForAuthState to signed-out drops always-on and page tools before exposing CIBA tools", async () => {
  const tools = installModelContext();
  const authenticated = { value: true };
  const { registry } = createRegistry({ tools, authenticated });
  await registry.registerAll();
  assert.ok(tools.has("env.list"));

  authenticated.value = false;
  await registry.syncForAuthState();

  assert.deepEqual([...tools.keys()].sort(), ["auth_status", "ciba_login"]);
  assert.deepEqual(registry.listCurrentTools().map((tool) => tool.name).sort(), ["auth_status", "ciba_login"]);

  authenticated.value = true;
  await registry.syncForAuthState();
  assert.equal(tools.has("ciba_login"), false);
  assert.ok(tools.has("env.list"));
  assert.ok(tools.has("user.search"));
});

test("executeTool returns handler failures as data and rethrows cancellation", async () => {
  const tools = installModelContext();
  const authenticated = { value: true };
  const { registry } = createRegistry({
    tools,
    authenticated,
    handlers: {
      "user.search": async () => {
        throw new Error("upstream failure");
      }
    }
  });
  await registry.registerAll();

  const failed = await registry.executeTool("user.search", {});
  assert.deepEqual(failed, { ok: false, error: "upstream failure" });

  const controller = new AbortController();
  controller.abort(new DOMException("cancelled", "AbortError"));
  await assert.rejects(
    () => registry.executeTool("user.search", {}, controller.signal),
    (error) => error.name === "AbortError"
  );
});
