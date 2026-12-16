import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import authRouter from "../server/routes/auth.js";
import operationsRouter from "../server/routes/operations.js";

const require = createRequire(new URL("../server/package.json", import.meta.url));
const express = require("express");

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => "application/json" },
    json: async () => payload,
    text: async () => JSON.stringify(payload)
  };
}

test("CIBA keeps PingOne tokens server-side and exposes only bounded broker operations", async () => {
  const originalFetch = globalThis.fetch;
  const savedEnv = { ...process.env };
  const upstreamCalls = [];
  let appServer;

  process.env.PINGONE_ENVIRONMENT_ID = "11111111-1111-4111-8111-111111111111";
  process.env.HEADLESS_CLIENT_ID = "11111111-1111-4111-8111-222222222222";
  process.env.HEADLESS_CLIENT_SECRET = "test-client-secret";

  const idToken = [
    Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url"),
    Buffer.from(JSON.stringify({ sub: "user-1", email: "admin@example.com" })).toString("base64url"),
    "unused"
  ].join(".");

  globalThis.fetch = async (url, options = {}) => {
    // Only the Express test server uses localhost; every other request is an
    // assertion-bearing fake of a PingOne upstream.
    if (String(url).startsWith("http://127.0.0.1:")) return originalFetch(url, options);
    upstreamCalls.push({ url: String(url), options });

    if (String(url).endsWith("/as/cibaAuthorization")) {
      return jsonResponse({ auth_req_id: "secret-auth-req", expires_in: 300, interval: 1 });
    }
    if (String(url).endsWith("/as/token")) {
      return jsonResponse({
        access_token: "secret-p1-access-token",
        id_token: idToken,
        refresh_token: "secret-p1-refresh-token",
        expires_in: 3600,
        scope: "openid profile email"
      });
    }
    if (String(url).endsWith("/as/revoke")) {
      return jsonResponse({});
    }
    if (String(url) === "https://api.pingone.com/v1/environments") {
      return jsonResponse({ _embedded: { environments: [{ id: "env-1", name: "Test env" }] } });
    }
    if (String(url).endsWith("/as/userinfo")) {
      return jsonResponse({ sub: "user-1", preferred_username: "admin@example.com" });
    }
    return jsonResponse({ error: "unexpected upstream URL" }, 404);
  };

  try {
    const app = express();
    app.use(express.json());
    app.use("/api/auth", authRouter);
    app.use("/api/operations", operationsRouter);
    await new Promise((resolve) => {
      appServer = app.listen(0, "127.0.0.1", resolve);
    });
    const base = `http://127.0.0.1:${appServer.address().port}`;
    const localJson = async (path, options = {}) => {
      const response = await originalFetch(`${base}${path}`, {
        ...options,
        headers: { "content-type": "application/json", ...(options.headers || {}) }
      });
      return { status: response.status, body: await response.json() };
    };

    const started = await localJson("/api/auth/start", {
      method: "POST",
      body: JSON.stringify({ email: "admin@example.com" })
    });
    assert.equal(started.status, 200);
    const requestId = started.body.request_id;
    assert.ok(requestId);

    const approved = await localJson(`/api/auth/status?request_id=${requestId}`);
    assert.equal(approved.body.status, "approved");

    const established = await localJson("/api/auth/token", {
      method: "POST",
      body: JSON.stringify({ request_id: requestId })
    });
    assert.equal(established.status, 200);
    const serializedEstablishment = JSON.stringify(established.body);
    assert.ok(established.body.session_token, "the browser needs an opaque broker handle");
    assert.ok(!serializedEstablishment.includes("secret-p1-access-token"));
    assert.ok(!serializedEstablishment.includes("secret-p1-refresh-token"));
    assert.ok(!Object.hasOwn(established.body, "access_token"));
    assert.ok(!Object.hasOwn(established.body, "id_token"));
    assert.ok(!Object.hasOwn(established.body, "refresh_token"));
    assert.equal(established.body.profile.sub, "user-1");

    const unauthenticated = await localJson("/api/operations/environments.list", {
      method: "POST",
      body: "{}"
    });
    assert.equal(unauthenticated.status, 401);

    const unknown = await localJson("/api/operations/arbitrary.admin.api", {
      method: "POST",
      headers: { authorization: `Bearer ${established.body.session_token}` },
      body: JSON.stringify({ url: "https://api.pingone.com/v1/environments" })
    });
    assert.equal(unknown.status, 404, "there is no generic PingOne proxy operation");

    const listed = await localJson("/api/operations/environments.list", {
      method: "POST",
      headers: { authorization: `Bearer ${established.body.session_token}` },
      body: "{}"
    });
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body.data, [{ id: "env-1", name: "Test env" }]);
    assert.ok(!JSON.stringify(listed.body).includes("secret-p1-access-token"));

    const adminCall = upstreamCalls.find((call) => call.url === "https://api.pingone.com/v1/environments");
    assert.equal(adminCall.options.headers.authorization, "Bearer secret-p1-access-token");

    const identity = await localJson("/api/operations/identity.userinfo", {
      method: "POST",
      headers: { authorization: `Bearer ${established.body.session_token}` },
      body: "{}"
    });
    assert.equal(identity.status, 200);
    assert.equal(identity.body.data.sub, "user-1");

    const loggedOut = await localJson("/api/auth/logout", {
      method: "POST",
      headers: { authorization: `Bearer ${established.body.session_token}` }
    });
    assert.equal(loggedOut.body.signed_in, false);
    assert.equal(loggedOut.body.revoked, true);
    assert.equal(Object.hasOwn(loggedOut.body, "end_session_path"), false, "CIBA must not request a browser signoff redirect");
    assert.deepEqual(loggedOut.body.token_revocation, [
      { hint: "refresh_token", ok: true },
      { hint: "access_token", ok: true }
    ]);
    const revocationCalls = upstreamCalls.filter((call) => call.url.endsWith("/as/revoke"));
    assert.equal(revocationCalls.length, 2);
    for (const call of revocationCalls) {
      assert.ok(call.options.headers.authorization.startsWith("Basic "), "CIBA revocation must use the confidential Worker credentials");
      assert.equal(call.options.body.get("client_id"), "11111111-1111-4111-8111-222222222222");
    }

    const afterLogout = await localJson("/api/operations/environments.list", {
      method: "POST",
      headers: { authorization: `Bearer ${established.body.session_token}` },
      body: "{}"
    });
    assert.equal(afterLogout.status, 401);
  } finally {
    if (appServer) await new Promise((resolve) => appServer.close(resolve));
    globalThis.fetch = originalFetch;
    for (const key of Object.keys(process.env)) {
      if (!Object.hasOwn(savedEnv, key)) delete process.env[key];
    }
    Object.assign(process.env, savedEnv);
  }
});
