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
import { destroyBrokerSession, getBrokerSession } from "../session-store.js";
import { sessionResponse } from "../lib/session-response.js";
import { consumeEndSessionUrl, createEndSessionPath, revokeSessionTokens } from "../lib/logout.js";

const router = Router();

// The tab-facing poll cadence. The AS's `interval` is a floor for OUR /token
// polls (CIBA anti-hammer discipline). PingOne sends interval: 2; a person
// seeing a push takes 10-60s to act, so retry_after to the tab is
// max(AS interval, this advisory).
const TAB_POLL_ADVISORY_S = Number(process.env.CIBA_TAB_POLL_ADVISORY_S) || 10;

// request_id → { auth_req_id, interval, expires_at, state, token, error, nextPollAt }
const pendingRequests = new Map();

// key (ip:<addr> or email:<addr>) → accepted /start attempt timestamps
const startAttempts = new Map();

// In-flight /start calls that have passed the pending cap check but have not
// yet produced a pendingRequests entry. Counted against the cap synchronously
// so concurrent requests cannot all pass the check before awaiting PingOne.
let startReservations = 0;

const TOKEN_RETENTION_MS = 5 * 60 * 1000;

function positiveIntEnv(name, fallback) {
  const value = Number(process.env[name]);
  const integer = Math.floor(value);
  return Number.isFinite(integer) && integer >= 1 ? integer : fallback;
}

function startWindowMs() {
  return positiveIntEnv("CIBA_START_WINDOW_MS", 10 * 60 * 1000);
}

function maxStartPerIp() {
  return positiveIntEnv("CIBA_START_MAX_PER_IP", 5);
}

function maxStartPerEmail() {
  return positiveIntEnv("CIBA_START_MAX_PER_EMAIL", 3);
}

function maxPendingRequests() {
  return positiveIntEnv("CIBA_MAX_PENDING", 100);
}

function pruneExpired() {
  const now = Date.now();
  for (const [id, entry] of pendingRequests) {
    if (now > entry.expires_at + TOKEN_RETENTION_MS) pendingRequests.delete(id);
  }
  const cutoff = now - startWindowMs();
  for (const [key, timestamps] of startAttempts) {
    const recent = timestamps.filter((timestamp) => timestamp > cutoff);
    if (recent.length > 0) startAttempts.set(key, recent);
    else startAttempts.delete(key);
  }
}

function recentAttempts(key, now) {
  const cutoff = now - startWindowMs();
  return (startAttempts.get(key) || []).filter((timestamp) => timestamp > cutoff);
}

function retryAfterSeconds(key, limit, now) {
  const recent = recentAttempts(key, now);
  if (recent.length < limit) return 0;
  return Math.max(1, Math.ceil((recent[0] + startWindowMs() - now) / 1000));
}

function recordStartAttempt(key, now) {
  const recent = recentAttempts(key, now);
  recent.push(now);
  startAttempts.set(key, recent);
}

function maskEmail(email) {
  const [local = "", domain = ""] = String(email).split("@");
  if (!domain) return "***";
  return `${local.slice(0, 1)}***@${domain}`;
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

  // This endpoint is unauthenticated: throttle per client address and per
  // target email, and cap concurrent ceremonies so it cannot be used to
  // spray approval pushes or grow memory without bound.
  const now = Date.now();
  const ipKey = `ip:${req.ip || req.socket?.remoteAddress || "unknown"}`;
  const emailKey = `email:${email.toLowerCase()}`;
  const retryAfter = Math.max(
    retryAfterSeconds(ipKey, maxStartPerIp(), now),
    retryAfterSeconds(emailKey, maxStartPerEmail(), now)
  );
  if (retryAfter > 0) {
    res.set("Retry-After", String(retryAfter));
    return res.status(429).json({
      error: "Too many CIBA approval requests. Try again later.",
      retry_after: retryAfter,
    });
  }

  const pendingCount = [...pendingRequests.values()].filter(
    (entry) => entry.state === "pending" || entry.state === "approved"
  ).length;
  if (pendingCount + startReservations >= maxPendingRequests()) {
    res.set("Retry-After", "60");
    return res.status(429).json({
      error: "Too many pending CIBA requests. Try again later.",
      retry_after: 60,
    });
  }

  // Reserve synchronously before any await; release in finally, after a
  // successful start has converted the reservation into a pending entry.
  startReservations += 1;
  recordStartAttempt(ipKey, now);
  recordStartAttempt(emailKey, now);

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

    console.log(`[auth] CIBA started — request_id: ${requestId}, login_hint: ${maskEmail(email)}`);

    // auth_req_id is NEVER returned to the client.
    return res.json({
      request_id: requestId,
      login_hint: email,
      expires_in: expiresIn,
      interval,
      retry_after: Math.max(interval, TAB_POLL_ADVISORY_S),
      detail: "An approval request is being pushed to the person's device. Poll /status.",
    });
  } catch (err) {
    console.error(`[auth] start error: ${err.message}`);
    return res.status(502).json({ error: "Could not reach PingOne CIBA endpoint.", detail: err.message });
  } finally {
    startReservations -= 1;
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
  const envId = process.env.PINGONE_ENVIRONMENT_ID ||
    (process.env.PINGONE_AS_BASE || "").match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i)?.[1] || "";
  const response = sessionResponse(tokenResponse, {
    envId,
    clientId: cibaClientId(),
    channel: "ciba"
  });
  entry.token = null;
  entry.state = "consumed";
  console.log(`[auth] broker session established — request_id: ${requestId}`);

  return res.json(response);
});

// Destroy the broker session immediately, then perform best-effort token
// revocation. Interactive browser-OIDC sessions also receive a one-time
// broker path that initiates OIDC RP-Initiated Logout at the IdP.
router.post("/logout", async (req, res) => {
  const match = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || "");
  const sessionToken = match ? match[1].trim() : "";
  const session = getBrokerSession(sessionToken);
  const revoked = destroyBrokerSession(sessionToken);
  const endSession = session ? createEndSessionPath(session) : null;
  const tokenRevocations = session ? await revokeSessionTokens(session) : [];

  return res.json({
    signed_in: false,
    revoked,
    token_revocation: tokenRevocations,
    ...(endSession ? { end_session_path: endSession.path, logout_state: endSession.state } : {})
  });
});

// The browser carries only an opaque state to this endpoint. The broker maps
// it to the server-held ID token and performs the actual IdP signoff redirect.
router.get("/logoff/redirect", (req, res) => {
  const endSessionUrl = consumeEndSessionUrl(String(req.query.state || ""));
  if (!endSessionUrl) {
    return res.status(400).json({ error: "Invalid, expired, or already-used logout state." });
  }
  return res.redirect(endSessionUrl);
});

export default router;
