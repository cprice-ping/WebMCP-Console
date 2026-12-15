import {
  cibaStart,
  cibaStatus,
  cibaCreateSession,
  toConsoleSession,
  getPendingCibaRequestId,
  clearPendingCibaRequestId,
  setPendingCibaRequestId
} from "../ciba-broker.js";
import { saveOidcSession } from "../pingone-oidc.js";

function parseField(schema, value) {
  if (schema.type === "boolean") {
    return value === "true";
  }
  if (schema.type === "number") {
    return Number(value);
  }
  return value;
}

export function attachEvents({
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
}) {
  const navButtons = app.querySelectorAll("[data-nav-page]");
  navButtons.forEach((button) => {
    button.addEventListener("click", () => {
      state.activePage = button.dataset.navPage;
      registry.syncToolsForCurrentPage();
      render();
    });
  });

  const envPicker = app.querySelector("[data-env-picker]");
  if (envPicker) {
    envPicker.addEventListener("change", () => {
      state.p1.selectedEnvId = envPicker.value;
      saveLastEnvId(state.p1.selectedEnvId);
      state.p1.users = null;
      state.p1.applications = null;
      state.p1.populations = null;
      render();
      workflows.loadEnvData();
    });
  }

  const authForm = app.querySelector("form[data-auth-form]");
  if (authForm) {
    authForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      const formData = new FormData(authForm);
      const envId = String(formData.get("envId") || "").trim();
      const clientId = String(formData.get("clientId") || "").trim();
      const redirectUri = String(formData.get("redirectUri") || "").trim();

      state.auth.config = { envId, clientId };
      saveOidcConfig(state.auth.config);

      try {
        const authUrl = await buildAuthorizationUrl({ envId, clientId, redirectUri });
        state.auth.status = "Redirecting to PingOne authorize endpoint...";
        render();
        window.location.assign(authUrl);
      } catch (error) {
        const message = error instanceof Error ? error.message : "Unknown OIDC error";
        state.auth.status = `Login setup failed: ${message}`;
        addActivity({ tool: "auth.login", result: state.auth.status });
        render();
      }
    });
  }

  const cibaForm = app.querySelector("form[data-ciba-form]");
  if (cibaForm) {
    cibaForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      const email = String(new FormData(cibaForm).get("email") || "").trim();
      if (!email) return;
      try {
        const start = await cibaStart(email);
        setPendingCibaRequestId(start.request_id);
        state.pendingCibaEmail = email;
        state.auth.status = "";
        addActivity({ tool: "ciba_login", result: `Backchannel auth started for ${email} (human-initiated)` });
        render();
        pollCibaForUi(start.request_id);
      } catch (error) {
        state.auth.status = `CIBA sign-in failed: ${error.message}`;
        addActivity({ tool: "ciba_login", result: `Error: ${error.message}` });
        render();
      }
    });
  }

  // UI-side CIBA polling: same broker, human-friendly completion.
  function pollCibaForUi(requestId, attempt = 0) {
    if (attempt > 60 || state.auth.session || getPendingCibaRequestId() !== requestId) return;
    setTimeout(async () => {
      try {
        if (state.auth.session || getPendingCibaRequestId() !== requestId) return;
        const status = await cibaStatus(requestId);
        if (getPendingCibaRequestId() !== requestId) return;
        if (status.status === "approved") {
          const brokerSession = await cibaCreateSession(requestId);
          // Sign-out can happen while either request is in flight; never
          // resurrect a session from an approval polling after logout.
          if (state.auth.session || getPendingCibaRequestId() !== requestId) return;
          state.auth.session = toConsoleSession(brokerSession);
          saveOidcSession(state.auth.session);
          clearPendingCibaRequestId();
          state.pendingCibaEmail = "";
          state.auth.status = "Login successful via push approval.";
          addActivity({ tool: "ciba_login", result: "Approved — session established." });
          await workflows.hydrateUserIdentity();
          await workflows.loadEnvironments();
          await registry.syncForAuthState();
          render();
          return;
        }
        if (status.status === "pending") {
          pollCibaForUi(requestId, attempt + 1);
          return;
        }
        clearPendingCibaRequestId();
        state.pendingCibaEmail = "";
        state.auth.status = `Sign-in ${status.status}.`;
        render();
      } catch (error) {
        state.auth.status = `CIBA polling failed: ${error.message}`;
        render();
      }
    }, 5000);
  }

  const signOutButton = app.querySelector("[data-signout]");
  if (signOutButton) {
    signOutButton.addEventListener("click", async () => {
      await signOut();
    });
  }

  const forms = app.querySelectorAll("form[data-tool-name]");
  forms.forEach((form) => {
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const toolName = form.dataset.toolName;
      const tool = registry.listCurrentTools().find((t) => t.name === toolName);
      if (!tool) {
        return;
      }

      const schemaProps = tool.inputSchema?.properties || {};
      const formData = new FormData(form);
      const args = {};
      Object.entries(schemaProps).forEach(([key, schema]) => {
        args[key] = parseField(schema, String(formData.get(key) ?? ""));
      });

      const outputElement = app.querySelector("#tool-output");
      if (outputElement) {
        outputElement.textContent = "Running...";
      }
      try {
        const result = await registry.invokeToolForDemo(toolName, args);
        const text = JSON.stringify(result, null, 2);
        addActivity({ tool: toolName, result: result?.message || text.slice(0, 200) });
        outputElement.textContent = text;
      } catch (error) {
        const message = error instanceof Error ? error.message : "Unknown error";
        outputElement.textContent = `Error: ${message}`;
        addActivity({ tool: toolName, result: `Error: ${message}` });
      }

      render();
    });
  });
}
