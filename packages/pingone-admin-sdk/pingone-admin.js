// PingOne Admin API
//
// Tenant management operations. The caller's OIDC access token (obtained via
// an authorization_code flow) is the credential — typically the token the
// WebMCP Console already holds after the user signs in.
//
// All functions accept an options object as their last parameter:
//   { apiBase?: string, signal?: AbortSignal }
//   apiBase — override the API root for non-production tenants.
//   signal  — AbortSignal; fetch calls reject with an AbortError when fired.

const DEFAULT_API_BASE = "https://api.pingone.com/v1";

async function _call(accessToken, method, url, body, { signal } = {}) {
  const res = await fetch(url, {
    method,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${accessToken}`
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal
  });
  const contentType = res.headers.get("content-type") || "";
  const payload = await (contentType.includes("json") ? res.json() : res.text()).catch(() => undefined);
  if (!res.ok) {
    const detail = typeof payload === "string" ? payload : JSON.stringify(payload);
    throw new Error(`PingOne ${method} ${url} failed ${res.status} ${res.statusText}: ${detail}`);
  }
  return payload;
}

function collection(payload, key) {
  return payload?._embedded?.[key] ?? [];
}

// ---- Environments ----

export async function listEnvironments(accessToken, { apiBase = DEFAULT_API_BASE, signal } = {}) {
  const data = await _call(accessToken, "GET", `${apiBase}/environments`, undefined, { signal });
  return collection(data, "environments");
}

// POST /environments is organization-scoped. Requires orgmgt:create:environment
// on the token; SANDBOX/PRODUCTION type and NA/EU/CA/AP region.
export async function createEnvironment(accessToken, payload, { apiBase = DEFAULT_API_BASE, signal } = {}) {
  return _call(accessToken, "POST", `${apiBase}/environments`, payload, { signal });
}

// ---- Users ----

export async function listUsers(accessToken, envId, { apiBase = DEFAULT_API_BASE, signal, limit } = {}) {
  const url = new URL(`${apiBase}/environments/${envId}/users`);
  if (limit !== undefined) url.searchParams.set("limit", String(limit));
  const data = await _call(accessToken, "GET", url.toString(), undefined, { signal });
  return collection(data, "users");
}

export async function getUser(accessToken, envId, userId, { apiBase = DEFAULT_API_BASE, signal } = {}) {
  return _call(accessToken, "GET", `${apiBase}/environments/${envId}/users/${userId}`, undefined, { signal });
}

// POST /environments/{envId}/users. PingOne requires `username` and
// `population.id` in the body.
export async function createUser(accessToken, envId, payload, { apiBase = DEFAULT_API_BASE, signal } = {}) {
  return _call(accessToken, "POST", `${apiBase}/environments/${envId}/users`, payload, { signal });
}

// Administrative enable/disable. PingOne models account suspension as a
// dedicated endpoint (permission dir:update:userEnabled) — not a PATCH on the
// user resource.
export async function setUserEnabled(accessToken, envId, userId, enabled, { apiBase = DEFAULT_API_BASE, signal } = {}) {
  return _call(accessToken, "PUT", `${apiBase}/environments/${envId}/users/${userId}/enabled`, { enabled }, { signal });
}

// ---- User MFA devices ----

export async function listUserDevices(accessToken, envId, userId, { apiBase = DEFAULT_API_BASE, signal } = {}) {
  const data = await _call(accessToken, "GET", `${apiBase}/environments/${envId}/users/${userId}/devices`, undefined, { signal });
  return collection(data, "devices");
}

// PingOne has no bulk device delete — resetting MFA means one DELETE per
// device. Each successful delete returns 204.
export async function deleteUserDevice(accessToken, envId, userId, deviceId, { apiBase = DEFAULT_API_BASE, signal } = {}) {
  return _call(accessToken, "DELETE", `${apiBase}/environments/${envId}/users/${userId}/devices/${deviceId}`, undefined, { signal });
}

// ---- Populations ----

export async function listPopulations(accessToken, envId, { apiBase = DEFAULT_API_BASE, signal } = {}) {
  const data = await _call(accessToken, "GET", `${apiBase}/environments/${envId}/populations`, undefined, { signal });
  return collection(data, "populations");
}

export async function createPopulation(accessToken, envId, payload, { apiBase = DEFAULT_API_BASE, signal } = {}) {
  return _call(accessToken, "POST", `${apiBase}/environments/${envId}/populations`, payload, { signal });
}

// ---- Applications ----

export async function listApplications(accessToken, envId, { apiBase = DEFAULT_API_BASE, signal, limit } = {}) {
  const url = new URL(`${apiBase}/environments/${envId}/applications`);
  if (limit !== undefined) url.searchParams.set("limit", String(limit));
  const data = await _call(accessToken, "GET", url.toString(), undefined, { signal });
  return collection(data, "applications");
}

export async function getApplication(accessToken, envId, appId, { apiBase = DEFAULT_API_BASE, signal } = {}) {
  return _call(accessToken, "GET", `${apiBase}/environments/${envId}/applications/${appId}`, undefined, { signal });
}

export async function updateApplication(accessToken, envId, appId, patch, { apiBase = DEFAULT_API_BASE, signal } = {}) {
  return _call(accessToken, "PATCH", `${apiBase}/environments/${envId}/applications/${appId}`, patch, { signal });
}

// Creates an OIDC application. Pass the full payload (type WEB_APP or
// SINGLE_PAGE_APP, protocol OPENID_CONNECT, redirectUris, ...).
export async function createOidcWebApp(accessToken, envId, payload, { apiBase = DEFAULT_API_BASE, signal } = {}) {
  return _call(accessToken, "POST", `${apiBase}/environments/${envId}/applications`, payload, { signal });
}

// Creates a worker (client_credentials) OIDC application.
export async function createOidcServiceApplication(accessToken, envId, displayName, options = {}, { apiBase = DEFAULT_API_BASE, signal } = {}) {
  const body = {
    name: displayName,
    enabled: options.enabled ?? true,
    type: "WORKER",
    protocol: "OPENID_CONNECT",
    grantTypes: ["CLIENT_CREDENTIALS"],
    tokenEndpointAuthMethod: options.tokenEndpointAuthMethod || "CLIENT_SECRET_BASIC",
    ...options.extra
  };
  return _call(accessToken, "POST", `${apiBase}/environments/${envId}/applications`, body, { signal });
}

export async function createApplicationGrant(accessToken, envId, appId, resourceId, scopeIds, { apiBase = DEFAULT_API_BASE, signal } = {}) {
  const body = {
    resource: { id: resourceId },
    scopes: scopeIds.map(id => ({ id }))
  };
  return _call(accessToken, "POST", `${apiBase}/environments/${envId}/applications/${appId}/grants`, body, { signal });
}

// ---- Resources & Scopes ----

export async function listResources(accessToken, envId, { expandScopes = false, apiBase = DEFAULT_API_BASE, signal } = {}) {
  const url = new URL(`${apiBase}/environments/${envId}/resources`);
  if (expandScopes) url.searchParams.set("expand", "scopes");
  const data = await _call(accessToken, "GET", url.toString(), undefined, { signal });
  return collection(data, "resources");
}

export async function listResourceScopes(accessToken, envId, resourceId, { apiBase = DEFAULT_API_BASE, signal } = {}) {
  const data = await _call(accessToken, "GET", `${apiBase}/environments/${envId}/resources/${resourceId}/scopes`, undefined, { signal });
  return collection(data, "scopes");
}

// ---- Audit activities ----

// GET /environments/{envId}/activities. Optional SCIM-style filter, e.g.
// recordedAt ge "2026-12-01T00:00:00Z" and action.type eq "USER.CREATED".
export async function listAuditActivities(accessToken, envId, { apiBase = DEFAULT_API_BASE, signal, limit, filter, cursor } = {}) {
  const url = new URL(`${apiBase}/environments/${envId}/activities`);
  if (limit !== undefined) url.searchParams.set("limit", String(limit));
  if (filter) url.searchParams.set("filter", filter);
  if (cursor) url.searchParams.set("cursor", cursor);
  const data = await _call(accessToken, "GET", url.toString(), undefined, { signal });

  const nextHref = data?._links?.next?.href;
  const nextCursor = nextHref
    ? new URL(nextHref, apiBase).searchParams.get("cursor")
    : null;
  return { activities: collection(data, "activities"), nextCursor: nextCursor || null };
}
