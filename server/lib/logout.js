import { randomUUID } from "crypto";

const LOGOUT_TTL_MS = 2 * 60 * 1000;
const logoutTransactions = new Map();

function pruneLogouts() {
  const now = Date.now();
  for (const [state, tx] of logoutTransactions) if (tx.expiresAt <= now) logoutTransactions.delete(state);
}

function pingOneBase(envId) {
  return process.env.PINGONE_AS_BASE || `https://auth.pingone.com/${envId}/as`;
}

// RFC 7009 is deliberately best-effort and separate from ending the browser
// SSO session. Public PKCE clients identify themselves by client_id; the CIBA
// Worker client authenticates with its existing confidential credentials.
export async function revokeSessionTokens(session) {
  const tokens = [
    ["refresh_token", session.tokenResponse.refresh_token],
    ["access_token", session.tokenResponse.access_token]
  ].filter(([, token]) => token);
  const results = [];

  for (const [hint, token] of tokens) {
    const body = new URLSearchParams({ token, token_type_hint: hint, client_id: session.clientId });
    const headers = { "content-type": "application/x-www-form-urlencoded" };
    if (session.channel === "ciba" && process.env.HEADLESS_CLIENT_SECRET) {
      headers.authorization = `Basic ${Buffer.from(`${session.clientId}:${process.env.HEADLESS_CLIENT_SECRET}`).toString("base64")}`;
    }
    try {
      const response = await fetch(`${pingOneBase(session.envId)}/revoke`, { method: "POST", headers, body });
      results.push({ hint, ok: response.ok });
      if (!response.ok) console.warn(`[logout] ${hint} revocation returned ${response.status}`);
    } catch (error) {
      results.push({ hint, ok: false });
      console.warn(`[logout] ${hint} revocation failed: ${error.message}`);
    }
  }
  return results;
}

// The SPA receives only this opaque one-time path. A subsequent navigation to
// the broker exchanges it for the standards-based redirect, so no ID token is
// serialized into the WebMCP tool result or localStorage.
export function createEndSessionPath(session) {
  if (session.channel !== "browser_oidc" || !session.tokenResponse.id_token) return null;
  const postLogoutUri = process.env.BROWSER_POST_LOGOUT_REDIRECT_URI || process.env.BROWSER_REDIRECT_URI;
  if (!postLogoutUri) return null;
  pruneLogouts();
  const state = randomUUID();
  logoutTransactions.set(state, {
    idToken: session.tokenResponse.id_token,
    clientId: session.clientId,
    postLogoutUri,
    expiresAt: Date.now() + LOGOUT_TTL_MS
  });
  return { state, path: `/api/auth/logoff/redirect?state=${encodeURIComponent(state)}` };
}

export function consumeEndSessionUrl(state) {
  pruneLogouts();
  const transaction = logoutTransactions.get(state);
  if (!transaction) return null;
  logoutTransactions.delete(state);
  const query = new URLSearchParams({
    id_token_hint: transaction.idToken,
    client_id: transaction.clientId,
    post_logout_redirect_uri: transaction.postLogoutUri,
    state
  });
  return `${pingOneBase(process.env.PINGONE_ENVIRONMENT_ID)}/signoff?${query}`;
}
