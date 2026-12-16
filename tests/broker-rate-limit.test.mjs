import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import authRouter from "../server/routes/auth.js";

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

test("CIBA start throttles per email/IP and caps pending ceremonies", async () => {
  const originalFetch = globalThis.fetch;
  const savedEnv = { ...process.env };
  let appServer;
  let upstreamStarts = 0;

  process.env.PINGONE_ENVIRONMENT_ID = "11111111-1111-4111-8111-111111111111";
  process.env.HEADLESS_CLIENT_ID = "11111111-1111-4111-8111-222222222222";
  process.env.HEADLESS_CLIENT_SECRET = "test-client-secret";
  delete process.env.PINGONE_AS_BASE;
  process.env.CIBA_MAX_PENDING = "1";
  process.env.CIBA_START_MAX_PER_IP = "2";
  process.env.CIBA_START_MAX_PER_EMAIL = "1";

  globalThis.fetch = async (url, options = {}) => {
    if (String(url).startsWith("http://127.0.0.1:")) return originalFetch(url, options);
    upstreamStarts += 1;
    return jsonResponse({ auth_req_id: `secret-auth-req-${upstreamStarts}`, expires_in: 300, interval: 2 });
  };

  try {
    const app = express();
    app.use(express.json());
    app.use("/api/auth", authRouter);
    await new Promise((resolve) => {
      appServer = app.listen(0, "127.0.0.1", resolve);
    });
    const base = `http://127.0.0.1:${appServer.address().port}`;
    const start = async (email) => {
      const response = await originalFetch(`${base}/api/auth/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email })
      });
      return { status: response.status, headers: response.headers, body: await response.json() };
    };

    const first = await start("one@example.com");
    assert.equal(first.status, 200);
    assert.equal(first.body.retry_after, 10, "start advertises the tab-facing poll cadence");
    assert.equal(upstreamStarts, 1);

    const sameEmail = await start("one@example.com");
    assert.equal(sameEmail.status, 429);
    assert.ok(sameEmail.body.retry_after >= 1);
    assert.ok(Number(sameEmail.headers.get("retry-after")) >= 1);
    assert.equal(upstreamStarts, 1, "throttled requests must not reach PingOne");

    const capped = await start("two@example.com");
    assert.equal(capped.status, 429);
    assert.match(capped.body.error, /Too many pending CIBA requests/);
    assert.equal(upstreamStarts, 1);

    process.env.CIBA_MAX_PENDING = "10";
    const second = await start("two@example.com");
    assert.equal(second.status, 200);
    assert.equal(upstreamStarts, 2);

    const ipLimited = await start("three@example.com");
    assert.equal(ipLimited.status, 429);
    assert.match(ipLimited.body.error, /Too many CIBA approval requests/);
    assert.equal(upstreamStarts, 2, "per-IP limit applies before the upstream call");
  } finally {
    if (appServer) await new Promise((resolve) => appServer.close(resolve));
    globalThis.fetch = originalFetch;
    for (const key of Object.keys(process.env)) {
      if (!Object.hasOwn(savedEnv, key)) delete process.env[key];
    }
    Object.assign(process.env, savedEnv);
  }
});
