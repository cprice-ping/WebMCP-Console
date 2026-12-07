import { NAV_GROUPS, WebMCPToolRegistry, pageLabel } from "./webmcp-runtime.js";
import { createP1Workflows } from "./workflows/p1-workflows.js";
import { attachEvents } from "./controllers/attach-events.js";
import { createViews } from "./views/console-views.js";
import {
  buildAuthorizationUrl,
  clearOidcSession,
  completeLoginFromCurrentUrl,
  getPreferredUsername,
  getAuthzEndpoint,
  loadOidcConfig,
  loadOidcSession,
  saveOidcConfig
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
    saveOidcConfig,
    buildAuthorizationUrl,
    clearOidcSession,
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
    // Register WebMCP tools only once the user is authenticated and the
    // environment list is loaded, so the agent sees a ready console.
    await registry.registerAll();
  }

  render();
}

bootstrap();
