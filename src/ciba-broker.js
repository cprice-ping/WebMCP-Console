// CIBA broker client for the WebMCP Admin Console.
//
// The tab NEVER navigates during a CIBA ceremony — the only waiting
// primitive is HTTP polling of the broker. auth_req_id lives server-side;
// this module only ever holds a random request_id.

const TX_KEY = "p1.ciba.requestId";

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

async function brokerFetch(path, options = {}) {
  const base = (window.CIBA_BROKER_BASE || "").replace(/\/$/, "");
  if (!base) {
    throw new Error("CIBA broker base URL is not configured.");
  }
  const response = await fetch(`${base}${path}`, {
    ...options,
    headers: {
      "content-type": "application/json",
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

// POST /api/auth/token — one-time pickup after approval.
export async function cibaPickupToken(requestId) {
  return brokerFetch("/api/auth/token", {
    method: "POST",
    body: JSON.stringify({ request_id: requestId })
  });
}

// Shape the picked-up token response into the app's OIDC session format
// (same keys completeLoginFromCurrentUrl() produces).
export function toOidcSession(tokenResponse) {
  const expiresIn = Number(tokenResponse.expires_in || 0);
  return {
    envId: tokenResponse.env_id || window.CIBA_PINGONE_ENV_ID || "",
    clientId: tokenResponse.client_id || "",
    scope: tokenResponse.scope || "openid profile email",
    tokenType: tokenResponse.token_type || "Bearer",
    accessToken: tokenResponse.access_token || "",
    idToken: tokenResponse.id_token || "",
    refreshToken: tokenResponse.refresh_token || "",
    expiresAt: expiresIn > 0 ? Date.now() + expiresIn * 1000 : null,
    authMode: "ciba"
  };
}
