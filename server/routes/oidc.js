import { Router } from "express";
import { createHash, randomBytes, randomUUID } from "crypto";
import { sessionResponse } from "../lib/session-response.js";

const router = Router();
const TRANSACTION_TTL_MS = 10 * 60 * 1000;
const MAX_TRANSACTIONS = 500;

// One-time Authorization Code transactions. Codes/state may transit the
// browser, but their PKCE verifier and resulting tokens remain server-side.
const transactions = new Map();

function browserClientId() {
  return process.env.BROWSER_CLIENT_ID || "";
}

function redirectUri() {
  return process.env.BROWSER_REDIRECT_URI || "";
}

function envId() {
  return process.env.PINGONE_ENVIRONMENT_ID || "";
}

function pingOneBase() {
  return process.env.PINGONE_AS_BASE || `https://auth.pingone.com/${envId()}/as`;
}

function pruneTransactions() {
  const now = Date.now();
  for (const [state, tx] of transactions) if (tx.expiresAt <= now) transactions.delete(state);
}

function decodeIdToken(idToken) {
  try {
    return JSON.parse(Buffer.from(idToken.split(".")[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

router.post("/start", (_req, res) => {
  pruneTransactions();
  if (!browserClientId() || !redirectUri() || !envId()) {
    return res.status(503).json({
      error: "Interactive sign-in is not configured.",
      detail: "Set BROWSER_CLIENT_ID, BROWSER_REDIRECT_URI, and PINGONE_ENVIRONMENT_ID. The interactive PKCE Worker application's Client ID needs no secret here."
    });
  }
  if (transactions.size >= MAX_TRANSACTIONS) {
    return res.status(429).json({ error: "Too many sign-ins are in progress. Try again shortly.", retry_after: 60 });
  }

  const state = randomUUID();
  const nonce = randomUUID();
  const codeVerifier = randomBytes(64).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
  transactions.set(state, {
    codeVerifier,
    nonce,
    redirectUri: redirectUri(),
    expiresAt: Date.now() + TRANSACTION_TTL_MS
  });

  const query = new URLSearchParams({
    response_type: "code",
    client_id: browserClientId(),
    redirect_uri: redirectUri(),
    scope: "openid profile email",
    state,
    nonce,
    code_challenge: codeChallenge,
    code_challenge_method: "S256"
  });

  return res.json({ authorization_url: `${pingOneBase()}/authorize?${query}` });
});

router.post("/complete", async (req, res) => {
  pruneTransactions();
  const state = typeof req.body?.state === "string" ? req.body.state.trim() : "";
  const code = typeof req.body?.code === "string" ? req.body.code.trim() : "";
  const transaction = transactions.get(state);
  if (!code || !transaction) {
    return res.status(400).json({ error: "Invalid, expired, or already-used authorization state. Start sign-in again." });
  }

  // Consume before the upstream call: state cannot be replayed concurrently.
  transactions.delete(state);
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    client_id: browserClientId(),
    redirect_uri: transaction.redirectUri,
    code_verifier: transaction.codeVerifier
  });

  try {
    const response = await fetch(`${pingOneBase()}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body
    });
    const tokenResponse = await response.json();
    if (!response.ok || !tokenResponse.access_token) {
      console.warn(`[oidc] code exchange failed: ${response.status} ${tokenResponse.error || "unknown"}`);
      return res.status(502).json({
        error: "PingOne rejected the authorization code.",
        detail: tokenResponse.error_description || tokenResponse.error || `HTTP ${response.status}`
      });
    }

    const claims = decodeIdToken(tokenResponse.id_token);
    const audience = Array.isArray(claims?.aud) ? claims.aud : [claims?.aud];
    if (!claims || claims.nonce !== transaction.nonce || !audience.includes(browserClientId())) {
      return res.status(502).json({ error: "The identity token did not match this sign-in transaction." });
    }

    console.log("[oidc] interactive browser session established");
    return res.json(sessionResponse(tokenResponse, {
      envId: envId(),
      clientId: browserClientId(),
      channel: "browser_oidc"
    }));
  } catch (error) {
    console.error(`[oidc] completion error: ${error.message}`);
    return res.status(502).json({ error: "Could not reach the PingOne token endpoint." });
  }
});

export default router;
