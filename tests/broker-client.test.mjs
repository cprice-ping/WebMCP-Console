import assert from "node:assert/strict";
import test from "node:test";
import { cibaCreateSession, toConsoleSession, brokerLogout } from "../src/ciba-broker.js";
import { createP1Workflows } from "../src/workflows/p1-workflows.js";

test("CIBA browser sessions retain only an opaque broker credential", async () => {
  const calls = [];
  globalThis.window = { CIBA_BROKER_BASE: "https://broker.example" };
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    if (String(url).endsWith("/api/auth/token")) {
      return {
        ok: true,
        json: async () => ({
          session_token: "opaque-broker-session",
          expires_at: "2026-12-16T00:00:00.000Z",
          env_id: "11111111-1111-4111-8111-111111111111",
          client_id: "client-1",
          scope: "openid profile email",
          profile: { sub: "user-1", preferred_username: "admin@example.com" }
        })
      };
    }
    if (String(url).endsWith("/api/operations/users.list")) {
      return {
        ok: true,
        json: async () => ({ data: [{ id: "user-1", username: "admin@example.com", enabled: true }] })
      };
    }
    if (String(url).endsWith("/api/auth/logout")) {
      return { ok: true, json: async () => ({ signed_in: false, revoked: true }) };
    }
    throw new Error(`Unexpected browser request: ${url}`);
  };

  const response = await cibaCreateSession("request-1");
  const session = toConsoleSession(response);
  assert.equal(session.brokerToken, "opaque-broker-session");
  assert.equal(Object.hasOwn(session, "accessToken"), false);
  assert.equal(Object.hasOwn(session, "idToken"), false);
  assert.equal(Object.hasOwn(session, "refreshToken"), false);
  assert.equal(session.userInfo.preferred_username, "admin@example.com");

  const workflows = createP1Workflows({
    state: {
      auth: { session },
      p1: { selectedEnvId: "11111111-1111-4111-8111-111111111111" }
    },
    render() {},
    addActivity() {},
    saveLastEnvId() {}
  });
  const result = await workflows.toolHandlers["user.search"]({ search: "admin" });
  assert.equal(result.ok, true);
  assert.equal(result.count, 1);
  const operationCall = calls.find((call) => call.url.endsWith("/api/operations/users.list"));
  assert.equal(operationCall.options.headers.authorization, "Bearer opaque-broker-session");
  assert.equal(calls.some((call) => call.url.startsWith("https://api.pingone.com")), false);

  await brokerLogout(session.brokerToken);
  const logoutCall = calls.find((call) => call.url.endsWith("/api/auth/logout"));
  assert.equal(logoutCall.options.headers.authorization, "Bearer opaque-broker-session");
});
