// ============================================================
// CIBA auth broker — routes
//
// Adapted from the WebMCP-Retail broker (server/routes/auth.js) and
// trimmed to sign-in ceremonies only: no HITL approval intents, no
// step-up context, no Authorize receipts. The Console's WebMCP tools
// are the only caller.
//
// Security notes (same posture as the retail broker):
//   - auth_req_id never leaves the server; the tab only holds request_id.
//   - CIBA requires client authentication: this broker authenticates with
//     the Console CIBA app's own credentials (HEADLESS_CLIENT_ID/SECRET,
//     client_secret_basic) — the standard OAuth client auth for the CIBA
//     grant, same method on /cibaAuthorization and the /token poll.
//   - request_id is a high-entropy random handle.
//   - In-memory store — single-instance demo only.
// ============================================================

import { Router } from "express";
import { randomUUID } from "crypto";
import { createBrokerSession, destroyBrokerSession } from "../session-store.js";

const router = Router();

// The tab-facing poll cadence. The AS's `interval` is a floor for OUR /token
// polls (CIBA anti-hammer discipline). PingOne sends interval: 2; a person
// seeing a push takes 10-60s to act, so retry_after to the tab is
// max(AS interval, this advisory).
const TAB_POLL_ADVISORY_S = Number(process.env.CIBA_TAB_POLL_ADVISORY_S) || 10;

// request_id → { auth_req_id, interval, expires_at, state, token, error, nextPollAt }
const pendingRequests = new Map();

const TOKEN_RETENTION_MS = 5 * 60 * 1000;

function pruneExpired() {
  const now = Date.now();
  for (const [id, entry] of pendingRequests) {
    if (now > entry.expires_at + TOKEN_RETENTION_MS) pendingRequests.delete(id);
  }
}

function pingOneBase() {
  return process.env.PINGONE_AS_BASE ||
    (process.env.PINGONE_ENVIRONMENT_ID
      ? `https://auth.pingone.com/${process.env.PINGONE_ENVIRONMENT_ID}/as`
      : null);
}

function cibaClientId() {
  return process.env.HEADLESS_CLIENT_ID || "";
}

function cibaClientSecret() {
  return process.env.HEADLESS_CLIENT_SECRET || "";
}

function clientAuthHeader() {
  const cred = Buffer.from(`${cibaClientId()}:${cibaClientSecret()}`).toString("base64");
  return `Basic ${cred}`;
}

// ── 1. Start a CIBA backchannel authorization ───────────────
router.post("/start", async (req, res) => {
  pruneExpired();

  if (!pingOneBase() || !cibaClientId() || !cibaClientSecret()) {
    return res.status(503).json({
      error: "CIBA broker not configured.",
      detail: "Set PINGONE_ENVIRONMENT_ID (or PINGONE_AS_BASE), HEADLESS_CLIENT_ID, and HEADLESS_CLIENT_SECRET; the Console CIBA app must have the CIBA grant enabled in PingOne.",
    });
  }

  // login_hint is REQUIRED in CIBA — the AS pushes to a specific person.
  const email = typeof req.body?.email === "string" ? req.body.email.trim() : "";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({
      error: "A valid email (login_hint) is required for CIBA.",
      detail: "CIBA pushes the approval to a specific person's device — ask the user for their account email address first.",
      code: "LOGIN_HINT_REQUIRED",
    });
  }

  try {
    const body = new URLSearchParams({
      scope: "openid profile email",
      login_hint: email,
      // PingOne caps binding_message at 8 chars — it's what the person
      // compares against the push notification.
      binding_message: "WebMCP",
    });

    // acr_values selects the CIBA flow policy when the tenant routes
    // multiple ceremonies through one client. Leave unset for the app's
    // default flow policy.
    if (process.env.CIBA_SIGNIN_ACR_VALUES) {
      body.set("acr_values", process.env.CIBA_SIGNIN_ACR_VALUES);
    }

    const resp = await fetch(`${pingOneBase()}/cibaAuthorization`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "Authorization": clientAuthHeader(),
      },
      body: body.toString(),
    });

    const data = await resp.json();
    if (!resp.ok) {
      console.warn(`[auth] cibaAuthorization failed: ${resp.status} ${JSON.stringify(data).slice(0, 300)}`);
      return res.status(502).json({
        error: "PingOne rejected the CIBA backchannel authorization.",
        detail: data.error_description ?? data.error ?? data.message ?? `HTTP ${resp.status}`,
      });
    }

    const requestId = randomUUID();
    const interval = Number(data.interval) || 5;
    const expiresIn = Number(data.expires_in) || 300;

    pendingRequests.set(requestId, {
      auth_req_id: data.auth_req_id,
      interval,
      expires_at: Date.now() + expiresIn * 1000,
      state: "pending",
      token: null,
      error: null,
      nextPollAt: 0,
    });

    console.log(`[auth] CIBA started — request_id: ${requestId}, login_hint: ${email}`);

    // auth_req_id is NEVER returned to the client.
    return res.json({
      request_id: requestId,
      login_hint: email,
      expires_in: expiresIn,
      interval,
      detail: "An approval request is being pushed to the person's device. Poll /status.",
    });
  } catch (err) {
    console.error(`[auth] start error: ${err.message}`);
    return res.status(502).json({ error: "Could not reach PingOne CIBA endpoint.", detail: err.message });
  }
});

// ── 2. Status: poll on behalf of the tab ─────────────────────
router.get("/status", async (req, res) => {
  pruneExpired();

  const requestId = String(req.query.request_id ?? "");
  const entry = pendingRequests.get(requestId);
  if (!entry) {
    return res.status(404).json({ error: "Unknown request_id.", status: "unknown" });
  }

  const now = Date.now();
  if (now > entry.expires_at && entry.state === "pending") {
    entry.state = "expired";
  }
  if (entry.state !== "pending") {
    return res.json({ status: entry.state, error: entry.error ?? undefined });
  }

  // Respect the interval the AS gave us (CIBA polling discipline).
  if (now < entry.nextPollAt) {
    return res.json({ status: "pending", retry_after: Math.max(Math.ceil((entry.nextPollAt - now) / 1000), TAB_POLL_ADVISORY_S) });
  }

  try {
    const body = new URLSearchParams({
      grant_type: "urn:openid:params:grant-type:ciba",
      auth_req_id: entry.auth_req_id,
    });

    const resp = await fetch(`${pingOneBase()}/token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "Authorization": clientAuthHeader(),
      },
      body: body.toString(),
    });

    const data = await resp.json();

    if (resp.ok && data.access_token) {
      entry.state = "approved";
      entry.token = data;
      const sub = data.id_token ? decodeSub(data.id_token) : null;
      console.log(`[auth] CIBA approved — request_id: ${requestId}, sub: ${maskSubject(sub)}`);

      return res.json({
        status: "approved",
        expires_in: data.expires_in ?? undefined,
      });
    }

    if (data.error === "authorization_pending") {
      entry.nextPollAt = now + (entry.interval * 1000);
      return res.json({ status: "pending", retry_after: Math.max(entry.interval, TAB_POLL_ADVISORY_S) });
    }
    if (data.error === "slow_down") {
      entry.interval = Math.min(entry.interval + 5, 60);
      entry.nextPollAt = now + (entry.interval * 1000);
      return res.json({ status: "pending", retry_after: Math.max(entry.interval, TAB_POLL_ADVISORY_S) });
    }
    if (data.error === "expired_token") {
      entry.state = "expired";
      return res.json({ status: "expired" });
    }
    if (data.error === "access_denied") {
      entry.state = "denied";
      return res.json({ status: "denied" });
    }

    console.warn(`[auth] unexpected CIBA token error: ${data.error ?? resp.status}`);
    entry.state = "error";
    entry.error = data.error_description ?? data.error ?? `HTTP ${resp.status}`;
    return res.json({ status: "error", error: entry.error });
  } catch (err) {
    console.error(`[auth] status poll error: ${err.message}`);
    return res.json({ status: "pending", retry_after: Math.max(entry.interval, TAB_POLL_ADVISORY_S) });
  }
});

// No token verification here is needed: the token came directly from PingOne
// over TLS. The id_token itself stays server-side; only selected display-safe
// claims are exposed for identity hydration in the console.
function decodeClaims(idToken) {
  try {
    return JSON.parse(Buffer.from(idToken.split(".")[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

function decodeSub(idToken) {
  return decodeClaims(idToken)?.sub || null;
}

function profileFromIdToken(idToken) {
  const claims = decodeClaims(idToken);
  if (!claims?.sub) return null;
  return {
    sub: claims.sub,
    preferred_username: claims.preferred_username || claims.email || "",
    username: claims.preferred_username || claims.email || "",
    email: claims.email || "",
    name: claims.name || "",
    given_name: claims.given_name || "",
    family_name: claims.family_name || ""
  };
}

function maskSubject(sub) {
  if (!sub || typeof sub !== "string") return "(unknown)";
  return `${sub.slice(0, 8)}…(${sub.length})`;
}

// ── 3. One-time broker-session establishment ─────────────────
// PingOne tokens are transferred from the pending ceremony into the
// server-side session store. The response NEVER contains an access token,
// id token, or refresh token — only an opaque broker-session credential.
router.post("/token", (req, res) => {
  pruneExpired();

  const requestId = String(req.body?.request_id ?? "");
  const entry = pendingRequests.get(requestId);

  if (!entry) {
    return res.status(404).json({ error: "Unknown request_id." });
  }
  if (entry.state !== "approved" || !entry.token) {
    return res.status(409).json({ error: `Session not ready — status: ${entry.state}.` });
  }

  const tokenResponse = entry.token;
  const profile = profileFromIdToken(tokenResponse.id_token);
  const envId = process.env.PINGONE_ENVIRONMENT_ID ||
    (process.env.PINGONE_AS_BASE || "").match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i)?.[1] || "";
  const session = createBrokerSession({
    tokenResponse,
    envId,
    clientId: cibaClientId(),
    profile
  });
  entry.token = null;
  entry.state = "consumed";
  console.log(`[auth] broker session established — request_id: ${requestId}`);

  return res.json({
    session_token: session.sessionToken,
    expires_at: new Date(session.expiresAt).toISOString(),
    env_id: envId,
    client_id: cibaClientId(),
    scope: tokenResponse.scope || "openid profile email",
    profile
  });
});

// Revoke the server-side session. The client clears its local session copy
// independently; an already invalid handle is still a successful sign-out.
router.post("/logout", (req, res) => {
  const match = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || "");
  const revoked = match ? destroyBrokerSession(match[1].trim()) : false;
  return res.json({ signed_in: false, revoked });
});

export default router;
