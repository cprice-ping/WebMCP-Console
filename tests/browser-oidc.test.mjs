import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import test from "node:test";
import oidcRouter from "../server/routes/oidc.js";
import authRouter from "../server/routes/auth.js";
import { getBrokerSession } from "../server/session-store.js";

const require = createRequire(new URL("../server/package.json", import.meta.url));
const express = require("express");
const CLIENT_ID = "9691a97b-0a88-49d5-b566-44ca4750b244";
const REDIRECT_URI = "https://cprice-ping.github.io/WebMCP-Console/";

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => "application/json" },
    json: async () => payload,
    text: async () => JSON.stringify(payload)
  };
}

function jwt(claims) {
  return `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.unused`;
}

async function withOidcBroker(options, run) {
  const originalFetch = globalThis.fetch;
  const savedEnv = { ...process.env };
  let server;
  let nonce;
  let verifier;
  let tokenRequest;
  const revocations = [];

  process.env.PINGONE_ENVIRONMENT_ID = "11111111-1111-4111-8111-111111111111";
  process.env.BROWSER_CLIENT_ID = CLIENT_ID;
  process.env.BROWSER_REDIRECT_URI = REDIRECT_URI;

  globalThis.fetch = async (url, requestOptions = {}) => {
    if (String(url).startsWith("http://127.0.0.1:")) return originalFetch(url, requestOptions);
    if (String(url).endsWith("/as/revoke")) {
      revocations.push(requestOptions);
      return jsonResponse({});
    }
    assert.ok(String(url).endsWith("/as/token"), "only the code exchange should call PingOne");
    tokenRequest = requestOptions;
    verifier = requestOptions.body.get("code_verifier");
    return jsonResponse({
      access_token: "secret-interactive-p1-access",
      refresh_token: "secret-interactive-p1-refresh",
      id_token: jwt({
        sub: "human-user",
        email: "human@example.com",
        nonce: options.wrongNonce ? "wrong-nonce" : nonce,
        aud: options.wrongAudience ? "some-other-client" : CLIENT_ID
      }),
      expires_in: 3600,
      scope: "openid profile email"
    });
  };

  try {
    const app = express();
    app.use(express.json());
    app.use("/api/auth/oidc", oidcRouter);
    app.use("/api/auth", authRouter);
    await new Promise((resolve) => { server = app.listen(0, "127.0.0.1", resolve); });
    const local = async (path, body, { method = "POST", headers = {}, redirect = "follow" } = {}) => {
      const response = await originalFetch(`http://127.0.0.1:${server.address().port}${path}`, {
        method,
        redirect,
        headers: { "content-type": "application/json", ...headers },
        body: method === "POST" ? JSON.stringify(body) : undefined
      });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        return { status: response.status, headers: Object.fromEntries(response.headers), body: null };
      }
      return { status: response.status, body: await response.json() };
    };

    const started = await local("/api/auth/oidc/start", {});
    assert.equal(started.status, 200);
    const authorizationUrl = new URL(started.body.authorization_url);
    assert.equal(authorizationUrl.pathname.endsWith("/as/authorize"), true);
    assert.equal(authorizationUrl.searchParams.get("client_id"), CLIENT_ID);
    assert.equal(authorizationUrl.searchParams.get("redirect_uri"), REDIRECT_URI);
    assert.equal(authorizationUrl.searchParams.get("response_type"), "code");
    assert.equal(authorizationUrl.searchParams.get("code_challenge_method"), "S256");
    assert.ok(!JSON.stringify(started.body).includes("code_verifier"));
    assert.ok(!JSON.stringify(started.body).includes("codeVerifier"));
    nonce = authorizationUrl.searchParams.get("nonce");

    const completed = await local("/api/auth/oidc/complete", {
      code: "one-time-code",
      state: authorizationUrl.searchParams.get("state")
    });
    await run({ completed, authorizationUrl, local, revocations, tokenRequest: () => tokenRequest, verifier: () => verifier });
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    globalThis.fetch = originalFetch;
    for (const key of Object.keys(process.env)) {
      if (!Object.hasOwn(savedEnv, key)) delete process.env[key];
    }
    Object.assign(process.env, savedEnv);
  }
}

test("interactive PKCE login keeps verifier and tokens server-side", async () => {
  await withOidcBroker({}, async ({ completed, authorizationUrl, local, revocations, tokenRequest, verifier }) => {
    assert.equal(completed.status, 200);
    assert.equal(completed.body.auth_mode, "browser_oidc");
    assert.equal(completed.body.profile.sub, "human-user");
    assert.ok(completed.body.session_token);

    assert.equal(JSON.stringify(completed.body).includes("secret-interactive-p1-access"), false);
    assert.equal(JSON.stringify(completed.body).includes("secret-interactive-p1-refresh"), false);
    assert.equal(Object.hasOwn(completed.body, "access_token"), false);
    assert.equal(Object.hasOwn(completed.body, "id_token"), false);

    assert.equal(tokenRequest().body.get("grant_type"), "authorization_code");
    assert.equal(tokenRequest().body.get("code"), "one-time-code");
    assert.equal(tokenRequest().body.get("client_id"), CLIENT_ID);
    assert.equal(tokenRequest().body.get("redirect_uri"), REDIRECT_URI);
    assert.equal(tokenRequest().body.get("code_verifier").length > 40, true);
    assert.equal(tokenRequest().body.has("client_secret"), false);
    assert.equal(tokenRequest().headers.authorization, undefined);

    const expectedChallenge = createHash("sha256").update(verifier()).digest("base64url");
    assert.equal(authorizationUrl.searchParams.get("code_challenge"), expectedChallenge);
    assert.equal(getBrokerSession(completed.body.session_token).channel, "browser_oidc");

    const loggedOut = await local("/api/auth/logout", {}, {
      headers: { authorization: `Bearer ${completed.body.session_token}` }
    });
    assert.equal(loggedOut.status, 200);
    assert.equal(loggedOut.body.signed_in, false);
    assert.equal(loggedOut.body.revoked, true);
    assert.deepEqual(loggedOut.body.token_revocation, [
      { hint: "refresh_token", ok: true },
      { hint: "access_token", ok: true }
    ]);
    assert.ok(loggedOut.body.end_session_path);
    assert.equal(loggedOut.body.logout_state, new URL(loggedOut.body.end_session_path, "http://broker.test").searchParams.get("state"));
    assert.equal(JSON.stringify(loggedOut.body).includes("id_token_hint"), false, "the ID token is not exposed in the tool response");
    assert.equal(getBrokerSession(completed.body.session_token), null);

    for (const revocation of revocations) {
      assert.equal(revocation.headers.authorization, undefined, "the interactive PKCE revocation uses no client secret");
      assert.equal(revocation.body.get("client_id"), CLIENT_ID);
    }

    const signoff = await local(loggedOut.body.end_session_path, undefined, { method: "GET", redirect: "manual" });
    assert.equal(signoff.status, 302);
    const signoffUrl = new URL(signoff.headers.location);
    assert.equal(signoffUrl.pathname.endsWith("/as/signoff"), true);
    assert.ok(signoffUrl.searchParams.get("id_token_hint"));
    assert.equal(signoffUrl.searchParams.get("client_id"), CLIENT_ID);
    assert.equal(signoffUrl.searchParams.get("post_logout_redirect_uri"), REDIRECT_URI);
    assert.equal(signoffUrl.searchParams.get("state"), loggedOut.body.logout_state);

    const replayedLogout = await local(loggedOut.body.end_session_path, undefined, { method: "GET", redirect: "manual" });
    assert.equal(replayedLogout.status, 400);

    const replay = await local("/api/auth/oidc/complete", {
      code: "one-time-code",
      state: authorizationUrl.searchParams.get("state")
    });
    assert.equal(replay.status, 400);
  });
});

test("interactive login rejects a mismatched ID-token nonce", async () => {
  await withOidcBroker({ wrongNonce: true }, async ({ completed, local, authorizationUrl }) => {
    assert.equal(completed.status, 502);
    assert.equal(Object.hasOwn(completed.body, "session_token"), false);
    const replay = await local("/api/auth/oidc/complete", {
      code: "one-time-code",
      state: authorizationUrl.searchParams.get("state")
    });
    assert.equal(replay.status, 400);
  });
});
