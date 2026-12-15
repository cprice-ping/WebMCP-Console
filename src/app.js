import { NAV_GROUPS, WebMCPToolRegistry, pageLabel } from "./webmcp-runtime.js";
import { createP1Workflows } from "./workflows/p1-workflows.js";
import { attachEvents } from "./controllers/attach-events.js";
import { createViews } from "./views/console-views.js";
import {
  cibaStart,
  cibaStatus,
  cibaCreateSession,
  toConsoleSession,
  brokerLogout,
  getPendingCibaRequestId,
  setPendingCibaRequestId,
  clearPendingCibaRequestId
} from "./ciba-broker.js";
import {
  buildAuthorizationUrl,
  clearOidcSession,
  completeLoginFromCurrentUrl,
  getPreferredUsername,
  getAuthzEndpoint,
  loadOidcConfig,
  loadOidcSession,
  saveOidcConfig,
  saveOidcSession
} from "./pingone-oidc.js";

const state = {
  activePage: "overview",
  auth: {
    config: loadOidcConfig(),
    session: loadOidcSession(),
    pendingCallback: false,
    status: ""
  },
  webmcp: {
    supported: false,
    registeredTools: []
  },
  p1: {
    environments: [],
    selectedEnvId: localStorage.getItem("p1.lastEnvId") || null,
    envsLoading: false,
    envsError: "",
    users: null,
    applications: null,
    populations: null,
    dataLoading: false
  },
  activity: []
};

// CIBA sessions created by older builds contain direct PingOne tokens. Do not
// carry them forward: containment starts with a fresh broker-backed approval.
if (state.auth.session?.authMode === "ciba" && !state.auth.session.brokerToken) {
  clearOidcSession();
  state.auth.session = null;
  state.auth.status = "CIBA session storage was upgraded; please sign in again.";
}

const app = document.querySelector("#app");

function saveLastEnvId(envId) {
  if (!envId) {
    return;
  }
  localStorage.setItem("p1.lastEnvId", envId);
}

function addActivity(entry) {
  state.activity.unshift({ ...entry, at: new Date().toLocaleTimeString() });
  state.activity = state.activity.slice(0, 12);
}

const workflows = createP1Workflows({
  state,
  render,
  addActivity,
  saveLastEnvId
});

// ── CIBA sign-in tools (registered while signed out) ─────────
// Mirrors the WebMCP-Retail pattern: start a backchannel authorization
// through the broker, then poll auth_status until the human approves.
const signoutToolHandlers = {
  async ciba_login(args) {
    if (state.auth.session) {
      return { ok: false, error: "Already signed in. ciba_login is only usable when signed out." };
    }
    const email = typeof args?.email === "string" ? args.email.trim() : "";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return {
        ok: false,
        error: "A valid email parameter is required — the approval request is pushed to that person's device. Ask the user for their account email address, then call this tool again."
      };
    }

    let start;
    try {
      start = await cibaStart(email);
    } catch (error) {
      return { ok: false, error: `CIBA broker unavailable: ${error.message}` };
    }

    setPendingCibaRequestId(start.request_id);
    addActivity({ tool: "ciba_login", result: `Backchannel auth started for ${email}` });
    render();

    return {
      ok: true,
      request_id: start.request_id,
      expires_in: start.expires_in,
      message: `An approval request has been pushed to ${email}'s device.`,
      next_step: `Tell the human to check their device (approve the notification, or use the emailed link). Then call auth_status { request_id: "${start.request_id}" } — poll it (respecting retry_after) until it returns approved; the session is established automatically.`
    };
  },

  async auth_status(args) {
    const requestId = typeof args?.request_id === "string" && args.request_id.trim()
      ? args.request_id.trim()
      : getPendingCibaRequestId();

    if (!requestId) {
      if (state.auth.session) {
        return {
          signed_in: true,
          auth_mode: state.auth.session.authMode || "browser",
          detail: "The tab has an active session."
        };
      }
      return {
        signed_in: false,
        detail: "No session. Use ciba_login (push approval) to sign in."
      };
    }

    let status;
    try {
      status = await cibaStatus(requestId);
    } catch (error) {
      return { ok: false, error: `Broker status check failed: ${error.message}` };
    }

    if (status.status === "approved") {
      try {
        if (getPendingCibaRequestId() !== requestId) {
          return { signed_in: false, status: "cancelled", detail: "This CIBA request was cleared by sign-out. Start a new ciba_login to sign in." };
        }
        const brokerSession = await cibaCreateSession(requestId);
        if (getPendingCibaRequestId() !== requestId) {
          return { signed_in: false, status: "cancelled", detail: "This CIBA request was cleared by sign-out. Start a new ciba_login to sign in." };
        }
        const session = toConsoleSession(brokerSession);
        state.auth.session = session;
        saveOidcSession(session);
        clearPendingCibaRequestId();
        addActivity({ tool: "ciba_login", result: "Approved — broker session established." });

        await workflows.hydrateUserIdentity();
        await workflows.loadEnvironments();
        await registry.syncForAuthState();
        render();

        return {
          status: "approved",
          signed_in: true,
          auth_mode: "ciba",
          message: "CIBA approval received out-of-band (push to the person's device). The tab now holds the signed-in session. All console tools are available."
        };
      } catch (error) {
        return {
          status: "approved",
          ok: false,
          error: `Approved but broker session establishment failed: ${error.message}. If the request was already consumed, start a fresh ciba_login.`
        };
      }
    }

    if (status.status === "pending") {
      return {
        status: "pending",
        retry_after: status.retry_after ?? 10,
        human_notification: {
          event: "awaiting",
          reason: "admin console sign-in",
          sent_to: "the person's device (push notification and email)"
        },
        detail: "The human has not approved yet. RELAY the human_notification facts to the person — they may not know what the request on their device is. Then wait retry_after seconds and poll again."
      };
    }

    // expired / denied / unknown / error — terminal.
    clearPendingCibaRequestId();
    if (status.status === "denied") {
      return {
        status: "denied",
        decision: "human_denied",
        terminal: true,
        detail: "The human declined the request. Do not retry it — report the decision and stop."
      };
    }
    return { status: status.status, error: status.error, detail: "Terminal state — start a new ciba_login if needed." };
  }
};

// Shared by the sign-out button and console.logout. Remove every local
// credential and cached identity record before exposing the sign-in tools;
// no old session or in-flight CIBA request can survive the transition.
async function signOut() {
  let brokerSessionRevoked = null;
  if (state.auth.session?.brokerToken) {
    try {
      const result = await brokerLogout(state.auth.session.brokerToken);
      brokerSessionRevoked = Boolean(result?.revoked);
    } catch {
      brokerSessionRevoked = false;
    }
  }
  clearPendingCibaRequestId();
  clearOidcSession();
  state.pendingCibaEmail = "";
  state.auth.session = null;
  state.auth.status = "Signed out.";
  state.p1.environments = [];
  state.p1.users = null;
  state.p1.applications = null;
  state.p1.populations = null;
  addActivity({ tool: "console.logout", result: "Session cleared from browser storage." });
  render();
  await registry.unregisterAll();
  const revocationFailed = brokerSessionRevoked === false;
  return {
    ok: true,
    signed_in: false,
    ...(brokerSessionRevoked !== null ? { broker_session_revoked: brokerSessionRevoked } : {}),
    message: revocationFailed
      ? "Local sign-in state was cleared, but the broker could not confirm session revocation; that server-side session remains usable until it expires."
      : "Signed out. The local session and CIBA state were destroyed, and any broker session was revoked. A fresh ciba_login or human sign-in is required."
  };
}

const registry = new WebMCPToolRegistry({
  getPage: () => state.activePage,
  setPage: (page) => {
    state.activePage = page;
    render();
  },
  getEnvironments: () => state.p1.environments,
  setEnvironment: (envId) => {
    state.p1.selectedEnvId = envId;
    saveLastEnvId(envId);
    state.p1.users = null;
    state.p1.applications = null;
    state.p1.populations = null;
    render();
    workflows.loadEnvData();
  },
  toolHandlers: workflows.toolHandlers,
  signoutToolHandlers: signoutToolHandlers,
  logoutHandler: signOut,
  isAuthenticated: () => Boolean(state.auth.session),
  onRegisteredSetChange: (names) => {
    state.webmcp.registeredTools = names;
    render();
  }
});

const views = createViews({
  state,
  registry,
  navGroups: NAV_GROUPS,
  pageLabel,
  getPreferredUsername,
  getAuthzEndpoint
});

state.webmcp.supported = registry.initialize().supported;

function render() {
  const isAuthenticated = Boolean(state.auth.session);

  if (!isAuthenticated) {
    app.innerHTML = views.loginPageMarkup();
  } else {
    app.innerHTML = views.renderConsoleShell();
  }

  attachEvents({
    app,
    state,
    registry,
    render,
    workflows,
    saveLastEnvId,
    signOut,
    saveOidcConfig,
    buildAuthorizationUrl,
    addActivity
  });
}

async function bootstrap() {
  state.auth.pendingCallback = true;
  render();

  try {
    const callback = await completeLoginFromCurrentUrl();
    if (callback.handled && callback.error) {
      state.auth.status = callback.error;
      addActivity({ tool: "auth.callback", result: callback.error });
    }
    if (callback.handled && callback.session) {
      state.auth.session = callback.session;
      state.auth.status = "Login successful. Tokens stored in localStorage.";
      addActivity({ tool: "auth.callback", result: "OIDC login completed and token received." });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown callback error";
    state.auth.status = `Callback handling failed: ${message}`;
    addActivity({ tool: "auth.callback", result: state.auth.status });
  }

  state.auth.pendingCallback = false;

  await workflows.hydrateUserIdentity();

  if (state.auth.session) {
    await workflows.loadEnvironments();
  }

  // Register the WebMCP tool set matching the auth state: CIBA sign-in pair
  // while signed out, the full console set once authenticated and the
  // environment list is loaded.
  await registry.registerAll();

  render();
}

bootstrap();
