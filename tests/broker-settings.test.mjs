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

test("fractional positive limits floor below 1 and fall back to defaults", async () => {
  const originalFetch = globalThis.fetch;
  const savedEnv = { ...process.env };
  let appServer;
  let upstreamStarts = 0;

  process.env.PINGONE_ENVIRONMENT_ID = "11111111-1111-4111-8111-111111111111";
  process.env.HEADLESS_CLIENT_ID = "11111111-1111-4111-8111-222222222222";
  process.env.HEADLESS_CLIENT_SECRET = "test-client-secret";
  delete process.env.PINGONE_AS_BASE;
  process.env.CIBA_MAX_PENDING = "100";
  process.env.CIBA_START_MAX_PER_IP = "0.5";
  process.env.CIBA_START_MAX_PER_EMAIL = "100";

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
      return { status: response.status, body: await response.json() };
    };

    // Fallback per-IP default is 5.
    const ipResults = [];
    for (let i = 0; i < 6; i += 1) {
      ipResults.push(await start(`ip-${i}@example.com`));
    }
    assert.deepEqual(
      ipResults.map((result) => result.status),
      [200, 200, 200, 200, 200, 429]
    );
    assert.match(ipResults[5].body.error, /Too many CIBA approval requests/);
    assert.equal(upstreamStarts, 5);

    // Fallback per-email default is 3.
    process.env.CIBA_START_MAX_PER_IP = "100";
    process.env.CIBA_START_MAX_PER_EMAIL = "0.5";
    const emailResults = [];
    for (let i = 0; i < 4; i += 1) {
      emailResults.push(await start("same@example.com"));
    }
    assert.deepEqual(
      emailResults.map((result) => result.status),
      [200, 200, 200, 429]
    );
    assert.equal(upstreamStarts, 8);
  } finally {
    if (appServer) await new Promise((resolve) => appServer.close(resolve));
    globalThis.fetch = originalFetch;
    for (const key of Object.keys(process.env)) {
      if (!Object.hasOwn(savedEnv, key)) delete process.env[key];
    }
    Object.assign(process.env, savedEnv);
  }
});
