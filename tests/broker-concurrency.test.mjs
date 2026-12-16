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

test("pending cap is reserved synchronously across concurrent starts and released on failure", async () => {
  const originalFetch = globalThis.fetch;
  const savedEnv = { ...process.env };
  let appServer;
  let upstreamStarts = 0;

  process.env.PINGONE_ENVIRONMENT_ID = "11111111-1111-4111-8111-111111111111";
  process.env.HEADLESS_CLIENT_ID = "11111111-1111-4111-8111-222222222222";
  process.env.HEADLESS_CLIENT_SECRET = "test-client-secret";
  delete process.env.PINGONE_AS_BASE;
  process.env.CIBA_MAX_PENDING = "1";
  process.env.CIBA_START_MAX_PER_IP = "10";
  process.env.CIBA_START_MAX_PER_EMAIL = "10";

  globalThis.fetch = async (url, options = {}) => {
    if (String(url).startsWith("http://127.0.0.1:")) return originalFetch(url, options);
    upstreamStarts += 1;
    const call = upstreamStarts;
    await new Promise((resolve) => setTimeout(resolve, 50));
    if (call === 1) {
      return jsonResponse({ error: "upstream unavailable" }, 502);
    }
    return jsonResponse({ auth_req_id: `secret-auth-req-${call}`, expires_in: 300, interval: 2 });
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
      return { status: response.status, body: await response.json() };
    };

    const concurrent = await Promise.all([
      start("a@example.com"),
      start("b@example.com")
    ]);
    assert.deepEqual(
      concurrent.map((result) => result.status).sort(),
      [429, 502],
      "one concurrent request must be rejected while the first holds the reservation"
    );
    assert.equal(upstreamStarts, 1, "only the reservation holder reaches PingOne");

    const afterFailure = await start("c@example.com");
    assert.equal(afterFailure.status, 200, "the failed upstream call must release its reservation");
    assert.equal(upstreamStarts, 2);
  } finally {
    if (appServer) await new Promise((resolve) => appServer.close(resolve));
    globalThis.fetch = originalFetch;
    for (const key of Object.keys(process.env)) {
      if (!Object.hasOwn(savedEnv, key)) delete process.env[key];
    }
    Object.assign(process.env, savedEnv);
  }
});
