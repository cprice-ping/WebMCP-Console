import {
  createApplicationGrant as directCreateApplicationGrant,
  createEnvironment as directCreateEnvironment,
  createOidcWebApp as directCreateOidcWebApp,
  createPopulation as directCreatePopulation,
  createUser as directCreateUser,
  deleteUserDevice as directDeleteUserDevice,
  getApplication as directGetApplication,
  listPopulations as directListPopulations,
  listUserDevices as directListUserDevices,
  readAllApplications as directReadAllApplications,
  readAuditActivities as directReadAuditActivities,
  readAllEnvironments as directReadAllEnvironments,
  readAllResources as directReadAllResources,
  readAllUsers as directReadAllUsers,
  readResourceScopes as directReadResourceScopes,
  readUserById as directReadUserById,
  setUserEnabled as directSetUserEnabled,
  updateApplication as directUpdateApplication
} from "../pingone-api.js";
import { fetchUserInfo, getSubjectClaim, saveOidcSession } from "../pingone-oidc.js";
import { brokerOperation } from "../ciba-broker.js";

const DEFAULT_SCOPES = ["openid", "profile", "email"];

function parseScopesCsv(value) {
  return String(value || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function normalizeName(value) {
  return String(value || "").trim().toLowerCase();
}

function clampLimit(value, fallback = 25, max = 100) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.floor(n), 1), max);
}

function matchesSearch(fields, needle) {
  if (!needle) return true;
  const n = needle.toLowerCase();
  return fields.some((field) => String(field || "").toLowerCase().includes(n));
}

// Trim tool results to the fields an agent needs — PingOne objects are large
// HAL documents and dumping them in full wastes context.
function trimUser(user) {
  return {
    id: user.id,
    username: user.username ?? "",
    email: user.email ?? "",
    name: [user.name?.given, user.name?.family].filter(Boolean).join(" "),
    enabled: Boolean(user.enabled),
    lifecycle: user.lifecycle?.status ?? "",
    createdAt: user.createdAt ?? ""
  };
}

function trimApplication(app) {
  return {
    id: app.id,
    name: app.name,
    type: app.type,
    protocol: app.protocol,
    enabled: Boolean(app.enabled),
    createdAt: app.createdAt ?? ""
  };
}

function trimApplicationDetail(app) {
  return {
    ...trimApplication(app),
    grantTypes: app.grantTypes ?? [],
    responseTypes: app.responseTypes ?? [],
    redirectUris: app.redirectUris ?? [],
    postLogoutRedirectUris: app.postLogoutRedirectUris ?? [],
    tokenEndpointAuthMethod: app.tokenEndpointAuthMethod ?? "",
    pkceEnforcement: app.pkceEnforcement ?? "",
    updatedAt: app.updatedAt ?? ""
  };
}

function trimPopulation(population) {
  return {
    id: population.id,
    name: population.name,
    userCount: population.userCount ?? 0,
    createdAt: population.createdAt ?? ""
  };
}

function trimEnvironment(env) {
  return {
    id: env.id,
    name: env.name,
    description: env.description ?? "",
    type: env.type,
    region: env.region ?? "",
    createdAt: env.createdAt ?? ""
  };
}

// Audit events are also large HAL documents; keep the review-relevant fields.
function trimActivity(activity) {
  return {
    id: activity.id,
    recordedAt: activity.recordedAt ?? "",
    actionType: activity.action?.type ?? "",
    description: activity.action?.description ?? activity.result?.description ?? "",
    result: activity.result?.status ?? "",
    correlationId: activity.correlationId ?? "",
    actorClientId: activity.actors?.client?.id ?? "",
    actorUserId: activity.actors?.user?.id ?? "",
    resources: Array.isArray(activity.resources)
      ? activity.resources.map((resource) => ({
          type: resource.type ?? "",
          id: resource.id ?? "",
          name: resource.name ?? ""
        }))
      : []
  };
}

function quoteFilterValue(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function parseAbsoluteRedirectUri(value) {
  try {
    const url = new URL(value);
    if (url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1")) {
      return { ok: true };
    }
    if (url.protocol === "https:") {
      return { ok: true };
    }
    return { ok: false, error: "redirectUri must be an https:// URI (or http://localhost for local development)." };
  } catch (_error) {
    return { ok: false, error: "redirectUri must be a valid absolute URI." };
  }
}

// Resolve an application by ID (exact) or name (exact, then prefix, then substring).
function resolveApplication(applications, needle) {
  return (
    applications.find((a) => String(a.id).toLowerCase() === needle) ||
    applications.find((a) => String(a.name).toLowerCase() === needle) ||
    applications.find((a) => String(a.name).toLowerCase().startsWith(needle)) ||
    applications.find((a) => String(a.name).toLowerCase().includes(needle))
  );
}

export function createP1Workflows({ state, render, addActivity, saveLastEnvId }) {
  // CIBA sessions use only the broker's closed operation vocabulary. Legacy
  // browser-OIDC sessions retain the direct Admin SDK transport for now.
  function transport(operation, input, signal, direct) {
    if (state.auth.session?.brokerToken) {
      return brokerOperation(state.auth.session.brokerToken, operation, input, { signal });
    }
    return direct();
  }

  function readAllEnvironments(token, { signal } = {}) {
    return transport("environments.list", {}, signal, () => directReadAllEnvironments(token, { signal }));
  }
  function createEnvironment(token, payload, { signal } = {}) {
    return transport("environments.create", payload, signal, () => directCreateEnvironment(token, payload, { signal }));
  }
  function readAllUsers(token, envId, { signal, limit } = {}) {
    return transport("users.list", { envId, limit }, signal, () => directReadAllUsers(token, envId, { signal, limit }));
  }
  function readUserById(token, envId, userId, { signal } = {}) {
    return transport("users.get", { envId, userId }, signal, () => directReadUserById(token, envId, userId, { signal }));
  }
  function createUser(token, envId, payload, { signal } = {}) {
    const input = {
      envId,
      username: payload.username,
      populationId: payload.population?.id,
      email: payload.email,
      given: payload.name?.given,
      family: payload.name?.family
    };
    return transport("users.create", input, signal, () => directCreateUser(token, envId, payload, { signal }));
  }
  function setUserEnabled(token, envId, userId, enabled, { signal } = {}) {
    return transport("users.set_enabled", { envId, userId, enabled }, signal, () => directSetUserEnabled(token, envId, userId, enabled, { signal }));
  }
  function listUserDevices(token, envId, userId, { signal } = {}) {
    return transport("users.devices.list", { envId, userId }, signal, () => directListUserDevices(token, envId, userId, { signal }));
  }
  function deleteUserDevice(token, envId, userId, deviceId, { signal } = {}) {
    return transport("users.devices.delete", { envId, userId, deviceId }, signal, () => directDeleteUserDevice(token, envId, userId, deviceId, { signal }));
  }
  function listPopulations(token, envId, { signal } = {}) {
    return transport("populations.list", { envId }, signal, () => directListPopulations(token, envId, { signal }));
  }
  function createPopulation(token, envId, payload, { signal } = {}) {
    return transport("populations.create", { envId, ...payload }, signal, () => directCreatePopulation(token, envId, payload, { signal }));
  }
  function readAllApplications(token, envId, { signal, limit } = {}) {
    return transport("applications.list", { envId, limit }, signal, () => directReadAllApplications(token, envId, { signal, limit }));
  }
  function getApplication(token, envId, applicationId, { signal } = {}) {
    return transport("applications.get", { envId, applicationId }, signal, () => directGetApplication(token, envId, applicationId, { signal }));
  }
  function updateApplication(token, envId, applicationId, patch, { signal } = {}) {
    return transport("applications.set_enabled", { envId, applicationId, enabled: patch.enabled }, signal, () => directUpdateApplication(token, envId, applicationId, patch, { signal }));
  }
  function createOidcWebApp(token, envId, payload, { signal } = {}) {
    return transport("applications.create", { envId, name: payload.name, ...payload }, signal, () => directCreateOidcWebApp(token, envId, payload, { signal }));
  }
  function createApplicationGrant(token, envId, applicationId, resourceId, scopeIds, { signal } = {}) {
    return transport("applications.grants.create", { envId, applicationId, resourceId, scopeIds }, signal, () => directCreateApplicationGrant(token, envId, applicationId, resourceId, scopeIds, { signal }));
  }
  function readAllResources(token, envId, { expandScopes = false, signal } = {}) {
    return transport("resources.list", { envId, expandScopes }, signal, () => directReadAllResources(token, envId, { expandScopes, signal }));
  }
  function readResourceScopes(token, envId, resourceId, { signal } = {}) {
    return transport("resources.scopes.list", { envId, resourceId }, signal, () => directReadResourceScopes(token, envId, resourceId, { signal }));
  }
  function readAuditActivities(token, envId, { signal, limit, filter, cursor } = {}) {
    return transport("audit.activities.list", { envId, limit, filter, cursor }, signal, () => directReadAuditActivities(token, envId, { signal, limit, filter, cursor }));
  }

  function requireSession() {
    if (!state.auth.session?.accessToken && !state.auth.session?.brokerToken) {
      return { ok: false, error: "No session credential available. Sign in again." };
    }
    return null;
  }

  function requireEnvironment() {
    if (!state.p1.selectedEnvId) {
      return { ok: false, error: "No active environment. Call console.select_environment first." };
    }
    return null;
  }

  function credential() {
    return {
      token: state.auth.session.brokerToken || state.auth.session.accessToken,
      envId: state.p1.selectedEnvId
    };
  }

  async function loadEnvData() {
    const { session } = state.auth;
    const envId = state.p1.selectedEnvId;
    if (!session || !envId) {
      return;
    }

    state.p1.dataLoading = true;
    render();

    const [usersResult, appsResult, populationsResult] = await Promise.allSettled([
      readAllUsers(session.accessToken, envId),
      readAllApplications(session.accessToken, envId),
      listPopulations(session.accessToken, envId)
    ]);

    if (usersResult.status === "fulfilled") {
      state.p1.users = usersResult.value;
    } else {
      addActivity({ tool: "pingone.users", result: `Error: ${usersResult.reason?.message}` });
    }
    if (appsResult.status === "fulfilled") {
      state.p1.applications = appsResult.value;
    } else {
      addActivity({ tool: "pingone.applications", result: `Error: ${appsResult.reason?.message}` });
    }
    if (populationsResult.status === "fulfilled") {
      state.p1.populations = populationsResult.value;
    } else {
      addActivity({ tool: "pingone.populations", result: `Error: ${populationsResult.reason?.message}` });
    }

    state.p1.dataLoading = false;
    render();
  }

  async function loadEnvironments() {
    if (!state.auth.session) {
      return;
    }
    state.p1.envsLoading = true;
    state.p1.envsError = "";
    render();

    try {
      const envs = await readAllEnvironments(state.auth.session.brokerToken || state.auth.session.accessToken);
      state.p1.environments = envs;

      const currentSelectionStillValid = envs.some((e) => e.id === state.p1.selectedEnvId);
      if (!currentSelectionStillValid) {
        state.p1.selectedEnvId = envs.length > 0 ? envs[0].id : null;
      }
      if (state.p1.selectedEnvId) {
        saveLastEnvId(state.p1.selectedEnvId);
      }

      addActivity({ tool: "pingone.environments", result: `Loaded ${envs.length} environment(s).` });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown error";
      state.p1.envsError = message;
      addActivity({ tool: "pingone.environments", result: `Error: ${message}` });
    }

    state.p1.envsLoading = false;
    if (state.p1.selectedEnvId) {
      await loadEnvData();
    }
  }

  async function hydrateUserIdentity() {
    if (!state.auth.session) {
      return;
    }

    if (state.auth.session.userInfo) {
      return;
    }

    const subject = getSubjectClaim(state.auth.session);
    const envId = state.auth.session.envId;

    if (subject && envId) {
      try {
        const user = await readUserById(state.auth.session.accessToken, envId, subject);
        state.auth.session.userInfo = {
          sub: user.id,
          preferred_username: user.username || user.email || "",
          username: user.username || "",
          name: [user.name?.given, user.name?.family].filter(Boolean).join(" ") || "",
          given_name: user.name?.given || "",
          family_name: user.name?.family || "",
          email: user.email || ""
        };
        saveOidcSession(state.auth.session);
        render();
        return;
      } catch (_error) {
        // Continue to fallback strategy.
      }
    }

    try {
      const userInfo = state.auth.session.brokerToken
        ? await brokerOperation(state.auth.session.brokerToken, "identity.userinfo", {})
        : await fetchUserInfo(state.auth.session);
      state.auth.session.userInfo = userInfo;
      saveOidcSession(state.auth.session);
      render();
    } catch (_error) {
      // Non-fatal: keep the app usable even if userinfo is unavailable.
    }
  }

  // ---- Tool handlers ----
  // All handlers return structured results ({ ok, message, data }) and never
  // throw on expected failures. Errors are returned as { ok: false, error } so
  // the agent can read them.

  async function userSearch(args, signal) {
    const guard = requireSession() || requireEnvironment();
    if (guard) return guard;
    const { token, envId } = credential();
    const users = await readAllUsers(token, envId, { signal, limit: 100 });
    const needle = String(args.search || "").trim();
    const limit = clampLimit(args.limit, 25);
    const matches = users.filter((u) =>
      matchesSearch([u.username, u.email, u.name?.given, u.name?.family], needle)
    );
    return {
      ok: true,
      message: `${matches.length} user(s) matched${matches.length > limit ? `; showing first ${limit}` : ""}.`,
      count: Math.min(matches.length, limit),
      users: matches.slice(0, limit).map(trimUser)
    };
  }

  async function userCreate(args, signal) {
    const guard = requireSession() || requireEnvironment();
    if (guard) return guard;
    const { token, envId } = credential();

    const username = String(args.username || "").trim();
    if (!username) {
      return { ok: false, error: "username is required." };
    }

    // PingOne requires population.id on create; fall back to the first
    // population when the caller doesn't pick one.
    let populationId = String(args.populationId || "").trim();
    if (!populationId) {
      const populations = await listPopulations(token, envId, { signal });
      populationId = populations[0]?.id;
      if (!populationId) {
        return { ok: false, error: "No populations exist in this environment. Use population.create first." };
      }
    }

    const payload = { username, population: { id: populationId } };
    const email = String(args.email || "").trim();
    if (email) payload.email = email;
    const given = String(args.givenName || "").trim();
    const family = String(args.familyName || "").trim();
    if (given || family) {
      payload.name = { ...(given ? { given } : {}), ...(family ? { family } : {}) };
    }

    const created = await createUser(token, envId, payload, { signal });
    await loadEnvData();
    const message = `Created user ${created.username}.`;
    addActivity({ tool: "user.create", result: message });
    return { ok: true, message, data: { id: created.id, username: created.username, populationId } };
  }

  async function userSetEnabled(args, signal) {
    const guard = requireSession() || requireEnvironment();
    if (guard) return guard;
    const { token, envId } = credential();

    const userId = String(args.userId || "").trim();
    if (!userId) {
      return { ok: false, error: "userId is required. Find it with user.search." };
    }
    const enabled = Boolean(args.enabled);
    await setUserEnabled(token, envId, userId, enabled, { signal });
    await loadEnvData();
    const message = `User ${userId} ${enabled ? "enabled" : "disabled"}.`;
    addActivity({ tool: "user.set_enabled", result: message });
    return { ok: true, message, data: { userId, enabled } };
  }

  async function userResetMfa(args, signal) {
    const guard = requireSession() || requireEnvironment();
    if (guard) return guard;
    const { token, envId } = credential();

    const userId = String(args.userId || "").trim();
    if (!userId) {
      return { ok: false, error: "userId is required. Find it with user.search." };
    }

    const devices = await listUserDevices(token, envId, userId, { signal });
    if (devices.length === 0) {
      return { ok: true, message: "User has no MFA devices registered.", data: { userId, deletedDevices: [] } };
    }

    // PingOne has no bulk delete: devices are removed one by one.
    const deletedDevices = [];
    for (const device of devices) {
      await deleteUserDevice(token, envId, userId, device.id, { signal });
      deletedDevices.push({ id: device.id, type: device.type });
    }

    const message = `Deleted ${deletedDevices.length} MFA device(s); the user must re-enroll at next sign-on.`;
    addActivity({ tool: "user.reset_mfa", result: message });
    return { ok: true, message, data: { userId, deletedDevices } };
  }

  async function populationList(args, signal) {
    const guard = requireSession() || requireEnvironment();
    if (guard) return guard;
    const { token, envId } = credential();
    const populations = await listPopulations(token, envId, { signal });
    state.p1.populations = populations;
    render();
    return {
      ok: true,
      message: `${populations.length} population(s) in this environment.`,
      count: populations.length,
      populations: populations.map(trimPopulation)
    };
  }

  async function populationCreate(args, signal) {
    const guard = requireSession() || requireEnvironment();
    if (guard) return guard;
    const { token, envId } = credential();

    const name = String(args.name || "").trim();
    if (!name) {
      return { ok: false, error: "name is required." };
    }
    const payload = { name };
    const description = String(args.description || "").trim();
    if (description) payload.description = description;

    const created = await createPopulation(token, envId, payload, { signal });
    await loadEnvData();
    const message = `Created population ${created.name}.`;
    addActivity({ tool: "population.create", result: message });
    return { ok: true, message, data: { id: created.id, name: created.name } };
  }

  async function appSearch(args, signal) {
    const guard = requireSession() || requireEnvironment();
    if (guard) return guard;
    const { token, envId } = credential();
    const apps = await readAllApplications(token, envId, { signal, limit: 100 });
    const needle = String(args.search || "").trim();
    const limit = clampLimit(args.limit, 25);
    const matches = apps.filter((a) => matchesSearch([a.name, a.type, a.protocol], needle));
    return {
      ok: true,
      message: `${matches.length} application(s) matched${matches.length > limit ? `; showing first ${limit}` : ""}.`,
      count: Math.min(matches.length, limit),
      applications: matches.slice(0, limit).map(trimApplication)
    };
  }

  async function appGet(args, signal) {
    const guard = requireSession() || requireEnvironment();
    if (guard) return guard;
    const { token, envId } = credential();

    const needle = normalizeName(args.application);
    if (!needle) {
      return { ok: false, error: "Pass an application ID or name." };
    }
    const apps = await readAllApplications(token, envId, { signal, limit: 100 });
    const summary = resolveApplication(apps, needle);
    if (!summary) {
      return {
        ok: false,
        error: `No application matching '${args.application}'.`,
        available: apps.map((a) => a.name)
      };
    }
    const app = await getApplication(token, envId, summary.id, { signal });
    return { ok: true, message: `Application ${app.name}.`, data: trimApplicationDetail(app) };
  }

  async function appCreateOidcWebApp(args, signal) {
    const guard = requireSession() || requireEnvironment();
    if (guard) return guard;
    const { token, envId } = credential();

    const appName = String(args.appName || "").trim();
    const redirectUri = String(args.redirectUri || "").trim();
    if (!appName || !redirectUri) {
      return { ok: false, error: "appName and redirectUri are required." };
    }
    const uriCheck = parseAbsoluteRedirectUri(redirectUri);
    if (!uriCheck.ok) {
      return { ok: false, error: uriCheck.error };
    }

    const appType = args.appType || "SINGLE_PAGE_APP";
    const tokenEndpointAuthMethod =
      args.tokenEndpointAuthMethod ||
      (appType === "SINGLE_PAGE_APP" ? "NONE" : "CLIENT_SECRET_BASIC");

    const parsedScopes = parseScopesCsv(args.scopesCsv);
    const requestedScopes = parsedScopes.length > 0 ? parsedScopes : DEFAULT_SCOPES;

    const resourceList = await readAllResources(token, envId, { expandScopes: true, signal });
    if (resourceList.length === 0) {
      return { ok: false, error: "No resources found in the selected environment." };
    }

    // Prefer the built-in OpenID resource, whose scopes are openid/profile/email.
    const resource =
      resourceList.find((r) => normalizeName(r.name) === "openid") ||
      resourceList.find((r) => normalizeName(r.type).includes("openid")) ||
      resourceList[0];

    const scopes = Array.isArray(resource?._embedded?.scopes)
      ? resource._embedded.scopes
      : await readResourceScopes(token, envId, resource.id, { signal });

    const resolvedScopeObjects = [];
    const missingScopes = [];
    for (const requested of requestedScopes) {
      const needle = normalizeName(requested);
      const scope =
        scopes.find((s) => normalizeName(s.name) === needle) ||
        scopes.find((s) => normalizeName(s.name).startsWith(needle)) ||
        scopes.find((s) => normalizeName(s.name).includes(needle));
      if (scope) {
        resolvedScopeObjects.push(scope);
      } else {
        missingScopes.push(requested);
      }
    }

    if (resolvedScopeObjects.length === 0) {
      return {
        ok: false,
        error: "None of the requested scopes were found for the selected resource.",
        availableScopes: scopes.map((s) => s.name)
      };
    }

    const payload = {
      enabled: true,
      name: appName,
      type: appType,
      protocol: "OPENID_CONNECT",
      grantTypes: ["AUTHORIZATION_CODE"],
      responseTypes: ["CODE"],
      redirectUris: [redirectUri],
      postLogoutRedirectUris: [String(args.postLogoutRedirectUri || redirectUri).trim()],
      tokenEndpointAuthMethod,
      pkceEnforcement: appType === "SINGLE_PAGE_APP" ? "S256_REQUIRED" : "OPTIONAL"
    };

    const createdApp = await createOidcWebApp(token, envId, payload, { signal });
    const grant = await createApplicationGrant(
      token,
      envId,
      createdApp.id,
      resource.id,
      resolvedScopeObjects.map((s) => s.id),
      { signal }
    );

    await loadEnvData();
    const message = `Created ${createdApp.name} (${appType}) with scopes: ${resolvedScopeObjects.map((s) => s.name).join(", ")}.`;
    addActivity({ tool: "app.create_oidc_web_app", result: message });

    return {
      ok: true,
      message,
      data: {
        appId: createdApp.id,
        appName: createdApp.name,
        appType,
        environmentId: envId,
        resourceId: resource.id,
        grantId: grant.id,
        appliedScopes: resolvedScopeObjects.map((s) => ({ id: s.id, name: s.name })),
        missingScopes
      }
    };
  }

  async function appSetEnabled(args, signal) {
    const guard = requireSession() || requireEnvironment();
    if (guard) return guard;
    const { token, envId } = credential();

    const enabled = Boolean(args.enabled);
    const needle = normalizeName(args.application);
    if (!needle) {
      return { ok: false, error: "Pass an application ID or name." };
    }
    const apps = await readAllApplications(token, envId, { signal, limit: 100 });
    const summary = resolveApplication(apps, needle);
    if (!summary) {
      return {
        ok: false,
        error: `No application matching '${args.application}'.`,
        available: apps.map((a) => a.name)
      };
    }
    const updated = await updateApplication(token, envId, summary.id, { enabled }, { signal });
    await loadEnvData();
    const message = `Application ${summary.name} ${enabled ? "enabled" : "disabled"}.`;
    addActivity({ tool: "app.set_enabled", result: message });
    return { ok: true, message, data: { id: summary.id, name: summary.name, enabled: updated.enabled ?? enabled } };
  }

  async function envList(args, signal) {
    const guard = requireSession();
    if (guard) return guard;
    const token = state.auth.session.brokerToken || state.auth.session.accessToken;
    const envs = await readAllEnvironments(token, { signal });
    state.p1.environments = envs;
    render();
    return {
      ok: true,
      message: `${envs.length} environment(s) in this organization.`,
      count: envs.length,
      environments: envs.map(trimEnvironment)
    };
  }

  async function auditSearch(args, signal) {
    const guard = requireSession() || requireEnvironment();
    if (guard) return guard;
    const { token, envId } = credential();

    const bounds = {};
    for (const param of ["since", "until"]) {
      const value = String(args[param] || "").trim();
      if (!value) continue;
      const timestamp = new Date(value);
      if (Number.isNaN(timestamp.getTime())) {
        return { ok: false, error: `${param} must be a valid ISO 8601 date or timestamp (for example 2026-12-01 or 2026-12-01T00:00:00Z).` };
      }
      bounds[param] = timestamp.toISOString();
    }

    const clauses = [];
    // PingOne defaults a missing single bound to ±24h, but rejects explicit
    // ranges of two years or more. Always complete a one-sided window:
    // since → now, or just under two years before until → until. Keep the
    // unbounded no-filter case unchanged so the API returns its latest page.
    if (bounds.since) {
      clauses.push(`recordedAt ge "${bounds.since}"`);
      clauses.push(`recordedAt lt "${bounds.until || new Date().toISOString()}"`);
    } else if (bounds.until) {
      const lower = new Date(bounds.until);
      lower.setUTCFullYear(lower.getUTCFullYear() - 2);
      lower.setUTCDate(lower.getUTCDate() + 1);
      clauses.push(`recordedAt ge "${lower.toISOString()}"`);
      clauses.push(`recordedAt lt "${bounds.until}"`);
    }

    const eventType = String(args.eventType || "").trim();
    if (eventType) {
      clauses.push(`action.type eq "${quoteFilterValue(eventType)}"`);
    }

    const filter = clauses.join(" and ");
    const limit = clampLimit(args.limit, 25, 200);
    const cursor = String(args.cursor || "").trim() || undefined;
    const { activities, nextCursor } = await readAuditActivities(token, envId, {
      signal,
      limit,
      filter: filter || undefined,
      cursor
    });

    return {
      ok: true,
      message: nextCursor
        ? `${activities.length} audit event(s) returned; more are available. Call audit.search again with next_cursor (and the same filters) for the next page.`
        : `${activities.length} audit event(s) in this page; no more matching events.`,
      count: activities.length,
      has_more: Boolean(nextCursor),
      ...(nextCursor ? { next_cursor: nextCursor } : {}),
      ...(filter ? { filter } : {}),
      activities: activities.map(trimActivity)
    };
  }

  async function envCreate(args, signal) {
    const guard = requireSession();
    if (guard) return guard;
    const token = state.auth.session.brokerToken || state.auth.session.accessToken;

    const name = String(args.name || "").trim();
    if (!name) {
      return { ok: false, error: "name is required." };
    }
    const payload = {
      name,
      region: args.region || "NA",
      type: args.type || "SANDBOX"
    };
    const description = String(args.description || "").trim();
    if (description) payload.description = description;

    const created = await createEnvironment(token, payload, { signal });
    await loadEnvironments();
    const message = `Created ${created.type} environment ${created.name} in region ${created.region}.`;
    addActivity({ tool: "env.create", result: message });
    return {
      ok: true,
      message,
      data: { id: created.id, name: created.name, type: created.type, region: created.region }
    };
  }

  return {
    loadEnvData,
    loadEnvironments,
    hydrateUserIdentity,
    toolHandlers: {
      "user.search": userSearch,
      "user.create": userCreate,
      "user.set_enabled": userSetEnabled,
      "user.reset_mfa": userResetMfa,
      "population.list": populationList,
      "population.create": populationCreate,
      "app.search": appSearch,
      "app.get": appGet,
      "app.create_oidc_web_app": appCreateOidcWebApp,
      "app.set_enabled": appSetEnabled,
      "env.list": envList,
      "env.create": envCreate,
      "audit.search": auditSearch
    }
  };
}
