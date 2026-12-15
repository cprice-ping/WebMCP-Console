// Closed operation vocabulary for the browser-facing broker API.
//
// This is deliberately NOT a PingOne proxy: callers choose one named
// operation and validated parameters, never a URL, path, or HTTP method.
// The PingOne access token comes only from the server-side session.
const OPERATIONS = new Set([
  "identity.userinfo",
  "environments.list", "environments.create",
  "users.list", "users.get", "users.create", "users.set_enabled",
  "users.devices.list", "users.devices.delete",
  "populations.list", "populations.create",
  "applications.list", "applications.get", "applications.create",
  "applications.set_enabled", "applications.grants.create",
  "resources.list", "resources.scopes.list",
  "audit.activities.list"
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertOperation(operation) {
  if (!OPERATIONS.has(operation)) {
    throw Object.assign(new Error(`Unknown operation '${operation}'.`), { statusCode: 404 });
  }
}

function text(value, name, { required = false } = {}) {
  const result = typeof value === "string" ? value.trim() : "";
  if (required && !result) throw Object.assign(new Error(`${name} is required.`), { statusCode: 400 });
  return result;
}

function uuid(value, name) {
  const result = text(value, name, { required: true });
  if (!UUID_RE.test(result)) throw Object.assign(new Error(`${name} must be a UUID.`), { statusCode: 400 });
  return result;
}

function choice(value, allowed, name, fallback) {
  const result = value || fallback;
  if (!allowed.includes(result)) {
    throw Object.assign(new Error(`${name} must be one of: ${allowed.join(", ")}.`), { statusCode: 400 });
  }
  return result;
}

function redirectUri(value) {
  const raw = text(value, "redirectUri", { required: true });
  try {
    const url = new URL(raw);
    if (url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname))) return raw;
  } catch {
    // Fall through to the public validation error.
  }
  throw Object.assign(new Error("redirectUri must be https:// or http://localhost/127.0.0.1."), { statusCode: 400 });
}

function clampLimit(value) {
  const number = Number(value) || 25;
  return Math.min(Math.max(Math.floor(number), 1), 200);
}

function collection(data, key) {
  return data?._embedded?.[key] ?? [];
}

function auditPage(data, apiBase) {
  const nextHref = data?._links?.next?.href;
  const nextCursor = nextHref ? new URL(nextHref, apiBase).searchParams.get("cursor") : null;
  return { activities: collection(data, "activities"), nextCursor: nextCursor || null };
}

function pingOneApiBase() {
  return (process.env.PINGONE_API_BASE || "https://api.pingone.com/v1").replace(/\/$/, "");
}

function pingOneAsBase(envId) {
  if (process.env.PINGONE_AS_BASE) return process.env.PINGONE_AS_BASE.replace(/\/$/, "");
  return `https://auth.pingone.com/${envId}/as`;
}

async function adminFetch(session, method, path, body, { query = {}, auth = false } = {}) {
  const base = auth ? pingOneAsBase(session.envId) : pingOneApiBase();
  const url = new URL(`${base}${path}`);
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== "" && value !== false) url.searchParams.set(key, String(value));
  }
  const response = await fetch(url, {
    method,
    headers: {
      authorization: `Bearer ${session.tokenResponse.access_token}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {})
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const contentType = response.headers.get("content-type") || "";
  const payload = await (contentType.includes("json") ? response.json() : response.text()).catch(() => undefined);
  if (!response.ok) {
    const detail = typeof payload === "string" ? payload : JSON.stringify(payload);
    const error = new Error(`PingOne ${method} ${path} failed (${response.status}): ${detail || response.statusText}`);
    error.statusCode = response.status >= 400 && response.status < 500 ? response.status : 502;
    throw error;
  }
  return payload;
}

// Returns the same domain objects/arrays the browser-side PingOne SDK used to
// return, allowing the workflow orchestration to remain transport-agnostic.
export async function executeOperation(session, operation, input = {}) {
  assertOperation(operation);
  const envId = ["identity.userinfo", "environments.list", "environments.create"].includes(operation)
    ? null
    : uuid(input.envId, "envId");

  let data;
  switch (operation) {
    case "identity.userinfo":
      return adminFetch(session, "GET", "/userinfo", undefined, { auth: true });
    case "environments.list":
      return collection(await adminFetch(session, "GET", "/environments"), "environments");
    case "environments.create":
      return adminFetch(session, "POST", "/environments", {
        name: text(input.name, "name", { required: true }),
        region: choice(input.region, ["NA", "EU", "CA", "AP"], "region", "NA"),
        type: choice(input.type, ["SANDBOX", "PRODUCTION"], "type", "SANDBOX"),
        ...(text(input.description, "description") ? { description: text(input.description, "description") } : {})
      });
    case "users.list":
      return collection(await adminFetch(session, "GET", `/environments/${envId}/users`, undefined, {
        query: { limit: input.limit === undefined ? undefined : clampLimit(input.limit) }
      }), "users");
    case "users.get":
      return adminFetch(session, "GET", `/environments/${envId}/users/${uuid(input.userId, "userId")}`);
    case "users.create":
      return adminFetch(session, "POST", `/environments/${envId}/users`, {
        username: text(input.username, "username", { required: true }),
        population: { id: uuid(input.populationId, "populationId") },
        ...(text(input.email, "email") ? { email: text(input.email, "email") } : {}),
        ...(input.given || input.family ? { name: { ...(input.given ? { given: text(input.given, "given") } : {}), ...(input.family ? { family: text(input.family, "family") } : {}) } } : {})
      });
    case "users.set_enabled":
      if (typeof input.enabled !== "boolean") throw Object.assign(new Error("enabled must be a boolean."), { statusCode: 400 });
      await adminFetch(session, "PUT", `/environments/${envId}/users/${uuid(input.userId, "userId")}/enabled`, { enabled: input.enabled });
      return { userId: input.userId, enabled: input.enabled };
    case "users.devices.list":
      return collection(await adminFetch(session, "GET", `/environments/${envId}/users/${uuid(input.userId, "userId")}/devices`), "devices");
    case "users.devices.delete":
      await adminFetch(session, "DELETE", `/environments/${envId}/users/${uuid(input.userId, "userId")}/devices/${uuid(input.deviceId, "deviceId")}`);
      return null;
    case "populations.list":
      return collection(await adminFetch(session, "GET", `/environments/${envId}/populations`), "populations");
    case "populations.create":
      return adminFetch(session, "POST", `/environments/${envId}/populations`, {
        name: text(input.name, "name", { required: true }),
        ...(text(input.description, "description") ? { description: text(input.description, "description") } : {})
      });
    case "applications.list":
      return collection(await adminFetch(session, "GET", `/environments/${envId}/applications`, undefined, {
        query: { limit: input.limit === undefined ? undefined : clampLimit(input.limit) }
      }), "applications");
    case "applications.get":
      return adminFetch(session, "GET", `/environments/${envId}/applications/${uuid(input.applicationId, "applicationId")}`);
    case "applications.create": {
      const type = choice(input.type, ["SINGLE_PAGE_APP", "WEB_APP"], "appType", "SINGLE_PAGE_APP");
      if (!Array.isArray(input.redirectUris) || input.redirectUris.length === 0) {
        throw Object.assign(new Error("redirectUris is required."), { statusCode: 400 });
      }
      return adminFetch(session, "POST", `/environments/${envId}/applications`, {
        enabled: input.enabled !== false,
        name: text(input.name, "name", { required: true }),
        type,
        protocol: "OPENID_CONNECT",
        grantTypes: ["AUTHORIZATION_CODE"],
        responseTypes: ["CODE"],
        redirectUris: input.redirectUris.map(redirectUri),
        postLogoutRedirectUris: Array.isArray(input.postLogoutRedirectUris) ? input.postLogoutRedirectUris.map(redirectUri) : [],
        tokenEndpointAuthMethod: choice(
          input.tokenEndpointAuthMethod,
          ["NONE", "CLIENT_SECRET_BASIC", "CLIENT_SECRET_POST"],
          "tokenEndpointAuthMethod",
          type === "SINGLE_PAGE_APP" ? "NONE" : "CLIENT_SECRET_BASIC"
        ),
        pkceEnforcement: type === "SINGLE_PAGE_APP" ? "S256_REQUIRED" : "OPTIONAL"
      });
    }
    case "applications.set_enabled":
      if (typeof input.enabled !== "boolean") throw Object.assign(new Error("enabled must be a boolean."), { statusCode: 400 });
      return adminFetch(session, "PATCH", `/environments/${envId}/applications/${uuid(input.applicationId, "applicationId")}`, { enabled: input.enabled });
    case "applications.grants.create":
      if (!Array.isArray(input.scopeIds) || input.scopeIds.length === 0) throw Object.assign(new Error("scopeIds is required."), { statusCode: 400 });
      return adminFetch(session, "POST", `/environments/${envId}/applications/${uuid(input.applicationId, "applicationId")}/grants`, {
        resource: { id: uuid(input.resourceId, "resourceId") },
        scopes: input.scopeIds.map((id) => ({ id: uuid(id, "scopeIds") }))
      });
    case "resources.list":
      return collection(await adminFetch(session, "GET", `/environments/${envId}/resources`, undefined, {
        query: { expand: input.expandScopes ? "scopes" : undefined }
      }), "resources");
    case "resources.scopes.list":
      return collection(await adminFetch(session, "GET", `/environments/${envId}/resources/${uuid(input.resourceId, "resourceId")}/scopes`), "scopes");
    case "audit.activities.list":
      data = await adminFetch(session, "GET", `/environments/${envId}/activities`, undefined, {
        query: { limit: clampLimit(input.limit), filter: input.filter || undefined, cursor: text(input.cursor, "cursor") || undefined }
      });
      return auditPage(data, pingOneApiBase());
    default:
      // assertOperation makes this unreachable.
      throw Object.assign(new Error(`Unknown operation '${operation}'.`), { statusCode: 404 });
  }
}
