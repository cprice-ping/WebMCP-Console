// Broker clients for both sign-in journeys to the WebMCP Admin Console.
//
// The tab NEVER navigates during a CIBA ceremony — the only waiting
// primitive is HTTP polling of the broker. auth_req_id and all PingOne tokens
// live server-side; this module holds only a request_id and an opaque,
// broker-scoped session credential — never a PingOne Admin API bearer token.

const TX_KEY = "p1.ciba.requestId";
const LOGOUT_STATE_KEY = "p1.oidc.logoutState";

function storageGet(key) {
  try {
    return sessionStorage.getItem(key);
  } catch (_error) {
    return null;
  }
}

function storageSet(key, value) {
  try {
    sessionStorage.setItem(key, value);
  } catch (_error) {
    // Polling still works in this session; only cross-reload resume is lost.
  }
}

function storageRemove(key) {
  try {
    sessionStorage.removeItem(key);
  } catch (_error) {
    // Ignore.
  }
}

export function getPendingCibaRequestId() {
  return storageGet(TX_KEY);
}

export function setPendingCibaRequestId(requestId) {
  if (requestId) {
    storageSet(TX_KEY, requestId);
  } else {
    storageRemove(TX_KEY);
  }
}

export function clearPendingCibaRequestId() {
  storageRemove(TX_KEY);
}

export function setPendingLogoutState(state) {
  if (state) storageSet(LOGOUT_STATE_KEY, state);
}

export function consumePendingLogoutState() {
  const state = storageGet(LOGOUT_STATE_KEY);
  storageRemove(LOGOUT_STATE_KEY);
  return state;
}

export function brokerLocation(path) {
  const base = (window.CIBA_BROKER_BASE || "").replace(/\/$/, "");
  if (!base || !path.startsWith("/")) throw new Error("Invalid broker logout URL.");
  return `${base}${path}`;
}

async function brokerFetch(path, { sessionToken, ephemeral, ...options } = {}) {
  const base = (window.CIBA_BROKER_BASE || "").replace(/\/$/, "");
  if (!base) {
    throw new Error("CIBA broker base URL is not configured.");
  }
  const response = await fetch(`${base}${path}`, {
    ...options,
    headers: {
      "content-type": "application/json",
      ...(sessionToken ? { authorization: `Bearer ${sessionToken}` } : {}),
      ...(options.headers || {})
    }
  });
  const payload = await response.json().catch(() => undefined);
  if (!response.ok) {
    const error = new Error(payload?.error || `Broker request failed (${response.status})`);
    error.payload = payload;
    throw error;
  }
  return payload;
}

// POST /api/auth/start — begins the backchannel authorization.
export async function cibaStart(email) {
  return brokerFetch("/api/auth/start", {
    method: "POST",
    body: JSON.stringify({ email })
  });
}

// GET /api/auth/status?request_id=… — proxy-polls the ceremony.
export async function cibaStatus(requestId) {
  return brokerFetch(`/api/auth/status?request_id=${encodeURIComponent(requestId)}`);
}

// POST /api/auth/token — one-time pickup after approval. PingOne tokens never
// cross this boundary: the response contains only an opaque broker session.
export async function cibaCreateSession(requestId) {
  return brokerFetch("/api/auth/token", {
    method: "POST",
    body: JSON.stringify({ request_id: requestId })
  });
}

// Interactive browser OIDC: the broker owns PKCE state/verifiers. A navigation
// returns only code+state; their exchange remains a server-to-server operation.
export async function beginInteractiveLogin() {
  return brokerFetch("/api/auth/oidc/start", { method: "POST", body: "{}" });
}

export async function completeInteractiveLogin(code, state) {
  return brokerFetch("/api/auth/oidc/complete", {
    method: "POST",
    body: JSON.stringify({ code, state })
  });
}

// Execute one of the broker's closed operation handlers. This credential is
// intentionally visible to the tab: it authorizes only these same operations,
// and is not accepted by the PingOne Admin API.
export async function brokerOperation(sessionToken, operation, input = {}, { signal } = {}) {
  const result = await brokerFetch(`/api/operations/${encodeURIComponent(operation)}`, {
    method: "POST",
    sessionToken,
    signal,
    body: JSON.stringify(input)
  });
  return result.data;
}

export async function brokerLogout(sessionToken) {
  if (!sessionToken) return null;
  return brokerFetch("/api/auth/logout", { method: "POST", sessionToken });
}

// Shape the broker response into the console's session format. Only a broker
// credential and non-sensitive profile data are retained in localStorage.
export function toConsoleSession(response) {
  return {
    envId: response.env_id || window.CIBA_PINGONE_ENV_ID || "",
    clientId: response.client_id || "",
    scope: response.scope || "openid profile email",
    brokerToken: response.session_token || "",
    expiresAt: response.expires_at ? Date.parse(response.expires_at) : null,
    authMode: response.auth_mode || "ciba",
    ...(response.profile ? { userInfo: response.profile } : {})
  };
}
