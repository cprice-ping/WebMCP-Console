function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[ch]);
}

function renderToolInputField(propName, schema) {
  if (Array.isArray(schema.enum)) {
    return `
      <label>
        ${escapeHtml(propName)}
        <select name="${escapeHtml(propName)}">
          ${schema.enum.map((v) => `<option value="${escapeHtml(v)}">${escapeHtml(v)}</option>`).join("")}
        </select>
      </label>
    `;
  }

  if (schema.type === "boolean") {
    return `
      <label>
        ${escapeHtml(propName)}
        <select name="${escapeHtml(propName)}">
          <option value="true">true</option>
          <option value="false">false</option>
        </select>
      </label>
    `;
  }

  return `
    <label>
      ${escapeHtml(propName)}
      <input name="${escapeHtml(propName)}" type="text" ${schema.type === "number" ? 'inputmode="numeric"' : ""} />
    </label>
  `;
}

function envTypeBadge(type) {
  const colours = { PRODUCTION: "#d44540", SANDBOX: "#0a7a78" };
  const colour = colours[type] || "#5a646b";
  return `<span class="env-badge" style="background:${colour}">${escapeHtml(type || "UNKNOWN")}</span>`;
}

function countOrDash(values, loading) {
  if (values === null || values === undefined) {
    return loading ? "&hellip;" : "&mdash;";
  }
  return values.length;
}

export function createViews({ state, registry, navGroups, pageLabel, getPreferredUsername, getAuthzEndpoint }) {
  function loginPageMarkup() {
    const { config, pendingCallback, status } = state.auth;
    const redirectUri = window.location.origin + window.location.pathname;
    const pendingCiba = state.pendingCibaEmail
      ? `<p class="auth-status">Approval request sent to <strong>${escapeHtml(state.pendingCibaEmail)}</strong>. Approve it on your device to sign in.</p>`
      : "";

    return `
      <div class="login-shell">
        <div class="login-box">
          <header class="login-header">
            <h1>PingOne Admin Console</h1>
            <p>Sign in with your PingOne credentials</p>
          </header>
          <section class="login-form-panel">
            <h2>OIDC Configuration</h2>
            <p class="auth-note">Enter your PingOne Admin Environment ID and OIDC SPA Client ID to begin login.</p>
            <form data-auth-form="true" class="auth-form">
              <label>
                PingOne EnvID
                <input name="envId" value="${escapeHtml(config.envId)}" placeholder="2087f9ab-c416-45c4-92f1-22bbc894407c" required />
              </label>
              <label>
                OIDC ClientID
                <input name="clientId" value="${escapeHtml(config.clientId)}" placeholder="e78f5782-cb8a-4b31-888a-32184f9afa48" required />
              </label>
              <label>
                Redirect URI
                <input name="redirectUri" value="${escapeHtml(redirectUri)}" readonly />
              </label>
              <button type="submit" class="login-button">${pendingCallback ? "Completing login..." : "Login with PingOne"}</button>
            </form>
            <p class="auth-status">${escapeHtml(status || "")}</p>
            <p class="auth-endpoint">Authorize endpoint: ${config.envId ? escapeHtml(getAuthzEndpoint(config.envId)) : "https://auth.pingone.com/&lt;envId&gt;/as/authorize"}</p>
            <hr class="login-divider" />
            <h2>Or sign in with a push approval (CIBA)</h2>
            <p class="auth-note">An approval request is sent to your device — no redirect. Used by the <code>ciba_login</code> WebMCP tool; requires the CIBA broker to be running.</p>
            ${pendingCiba}
            <form data-ciba-form="true" class="auth-form">
              <label>
                Account Email
                <input name="email" type="email" placeholder="admin@example.com" required />
              </label>
              <button type="submit" class="login-button">Send approval to my device</button>
            </form>
          </section>
          <section class="login-form-panel agent-note">
            <h2>For AI agents (WebMCP)</h2>
            <p class="auth-note">
              This app exposes live tools via <code>document.modelContext</code> (WebMCP).
              Enumerate the registered tools and prefer calling them over driving these forms.
              While signed out, <code>ciba_login</code> and <code>auth_status</code> are available:
              call <code>ciba_login</code> with the user's account email, tell the user to approve
              the push on their device, then poll <code>auth_status</code> with the returned
              <code>request_id</code> until approved — the session establishes itself.
              Once signed in, the full console tool set is registered;
              start with <code>console.open_page</code>, <code>console.select_environment</code>,
              and <code>env.list</code>.
            </p>
          </section>
        </div>
      </div>
    `;
  }

  function authHeaderMarkup() {
    const { session, status } = state.auth;

    if (!session) {
      return "";
    }

    const preferredUsername = getPreferredUsername(session) || session.userInfo?.email || "Unknown user";

    return `
      <div class="auth-header-bar">
        <div class="auth-badge">Signed in as ${escapeHtml(preferredUsername)}</div>
        <div class="auth-header-actions">
          <button type="button" class="secondary danger" data-signout="true">Sign Out</button>
        </div>
        <p class="auth-header-status">${escapeHtml(status || "")}</p>
      </div>
    `;
  }

  function overviewContent() {
    return `
      <section class="panel">
        <h2>Environment Overview</h2>
        <p>Environment-scoped data for <strong>${escapeHtml(state.p1.environments.find((e) => e.id === state.p1.selectedEnvId)?.name || "no environment selected")}</strong>.</p>
        <div class="stats-grid">
          <article>
            <h3>Users</h3>
            <p>${countOrDash(state.p1.users, state.p1.dataLoading)}</p>
          </article>
          <article>
            <h3>Applications</h3>
            <p>${countOrDash(state.p1.applications, state.p1.dataLoading)}</p>
          </article>
          <article>
            <h3>Populations</h3>
            <p>${countOrDash(state.p1.populations, state.p1.dataLoading)}</p>
          </article>
        </div>
      </section>
      <section class="panel">
        <h2>WebMCP tools</h2>
        <p>Tools are registered with <code>document.modelContext</code> for the current page. Switching pages replaces the page-scoped tools (via an AbortController per the WebMCP spec); common tools stay registered.</p>
        <p>Run a tool from the right-hand pane to see its structured result here.</p>
      </section>
    `;
  }

  function usersContent() {
    const { users, dataLoading } = state.p1;
    let body;
    if (dataLoading) {
      body = `<p class="data-loading">Loading users&hellip;</p>`;
    } else if (!users) {
      body = `<p class="data-empty">No environment selected.</p>`;
    } else if (users.length === 0) {
      body = `<p class="data-empty">No users found in this environment.</p>`;
    } else {
      body = `
        <div class="table-like">
          <div class="row users-row head"><span>Username</span><span>Name</span><span>Email</span><span>Enabled</span><span>Created</span></div>
          ${users
            .map(
              (u) => `
            <div class="row users-row">
              <span>${escapeHtml(u.username) || "&mdash;"}</span>
              <span>${escapeHtml([u.name?.given, u.name?.family].filter(Boolean).join(" ")) || "&mdash;"}</span>
              <span>${escapeHtml(u.email) || "&mdash;"}</span>
              <span>${u.enabled ? "Yes" : "No"}</span>
              <span>${u.createdAt ? escapeHtml(new Date(u.createdAt).toLocaleDateString()) : "&mdash;"}</span>
            </div>`
            )
            .join("")}
        </div>`;
    }
    return `
      <section class="panel">
        <h2>Users <span class="count-badge">${users ? users.length : ""}</span></h2>
        ${body}
      </section>
    `;
  }

  function populationsContent() {
    const { populations, dataLoading } = state.p1;
    let body;
    if (dataLoading) {
      body = `<p class="data-loading">Loading populations&hellip;</p>`;
    } else if (!populations) {
      body = `<p class="data-empty">No environment selected.</p>`;
    } else if (populations.length === 0) {
      body = `<p class="data-empty">No populations found in this environment.</p>`;
    } else {
      body = `
        <div class="table-like">
          <div class="row pops-row head"><span>Name</span><span>Users</span><span>Created</span><span>ID</span></div>
          ${populations
            .map(
              (p) => `
            <div class="row pops-row">
              <span>${escapeHtml(p.name)}</span>
              <span>${p.userCount ?? 0}</span>
              <span>${p.createdAt ? escapeHtml(new Date(p.createdAt).toLocaleDateString()) : "&mdash;"}</span>
              <span class="mono-id">${escapeHtml(p.id)}</span>
            </div>`
            )
            .join("")}
        </div>`;
    }
    return `
      <section class="panel">
        <h2>Populations <span class="count-badge">${populations ? populations.length : ""}</span></h2>
        ${body}
      </section>
    `;
  }

  function applicationsContent() {
    const { applications, dataLoading } = state.p1;
    let body;
    if (dataLoading) {
      body = `<p class="data-loading">Loading applications&hellip;</p>`;
    } else if (!applications) {
      body = `<p class="data-empty">No environment selected.</p>`;
    } else if (applications.length === 0) {
      body = `<p class="data-empty">No applications found in this environment.</p>`;
    } else {
      body = `
        <div class="table-like">
          <div class="row apps-row head"><span>Name</span><span>Type</span><span>Protocol</span><span>Enabled</span><span>Created</span></div>
          ${applications
            .map(
              (a) => `
            <div class="row apps-row">
              <span>${escapeHtml(a.name)}</span>
              <span>${escapeHtml(a.type)}</span>
              <span>${escapeHtml(a.protocol)}</span>
              <span>${a.enabled ? "Yes" : "No"}</span>
              <span>${a.createdAt ? escapeHtml(new Date(a.createdAt).toLocaleDateString()) : "&mdash;"}</span>
            </div>`
            )
            .join("")}
        </div>`;
    }
    return `
      <section class="panel">
        <h2>Applications <span class="count-badge">${applications ? applications.length : ""}</span></h2>
        ${body}
      </section>
    `;
  }

  function environmentsContent() {
    const { environments, envsLoading } = state.p1;
    let body;
    if (envsLoading) {
      body = `<p class="data-loading">Loading environments&hellip;</p>`;
    } else if (environments.length === 0) {
      body = `<p class="data-empty">No environments found.</p>`;
    } else {
      body = `
        <div class="table-like">
          <div class="row envs-row head"><span>Name</span><span>Type</span><span>Region</span><span>ID</span></div>
          ${environments
            .map(
              (e) => `
            <div class="row envs-row">
              <span>${escapeHtml(e.name)}</span>
              <span>${envTypeBadge(e.type)}</span>
              <span>${escapeHtml(e.region) || "&mdash;"}</span>
              <span class="mono-id">${escapeHtml(e.id)}</span>
            </div>`
            )
            .join("")}
        </div>`;
    }
    return `
      <section class="panel">
        <h2>Environments <span class="count-badge">${environments.length}</span></h2>
        ${body}
      </section>
    `;
  }

  function pageContentMarkup(pageId) {
    switch (pageId) {
      case "overview":
        return overviewContent();
      case "users":
        return usersContent();
      case "populations":
        return populationsContent();
      case "applications":
        return applicationsContent();
      case "environments":
        return environmentsContent();
      default:
        return `<section class="panel"><h2>Unknown page</h2></section>`;
    }
  }

  function renderToolsMarkup() {
    const tools = registry.listCurrentTools();

    return tools
      .map((tool) => {
        const properties = tool.inputSchema?.properties || {};
        const propEntries = Object.entries(properties);

        return `
          <article class="tool-card">
            <header>
              <h3>${escapeHtml(tool.title || tool.name)}</h3>
              <code>${escapeHtml(tool.name)}</code>
            </header>
            <p>${escapeHtml(tool.description)}</p>
            <form data-tool-name="${escapeHtml(tool.name)}">
              ${propEntries.map(([name, schema]) => renderToolInputField(name, schema)).join("")}
              <button type="submit">Run Tool</button>
            </form>
          </article>
        `;
      })
      .join("");
  }

  function topNavMarkup() {
    const { environments, selectedEnvId, envsLoading, envsError } = state.p1;
    const selected = environments.find((e) => e.id === selectedEnvId);

    return `
      <div class="top-nav-bar">
        <div class="top-nav-brand">PingOne Admin Console</div>
        <div class="top-nav-env">
          <label for="env-picker">Environment</label>
          ${envsLoading
            ? `<span class="env-loading">Loading environments&hellip;</span>`
            : envsError
            ? `<span class="env-error">${escapeHtml(envsError)}</span>`
            : `<select id="env-picker" data-env-picker="true">
                ${environments.length === 0
                  ? `<option value="">No environments found</option>`
                  : environments
                      .map(
                        (e) =>
                          `<option value="${escapeHtml(e.id)}" ${e.id === selectedEnvId ? "selected" : ""}>${escapeHtml(e.name)} (${escapeHtml(e.type)})</option>`
                      )
                      .join("")}
               </select>
               ${selected ? envTypeBadge(selected.type) : ""}`}
        </div>
      </div>
    `;
  }

  function webmcpStatusMarkup() {
    if (!state.webmcp.supported) {
      return "WebMCP unavailable in this browser context";
    }
    return `WebMCP active: ${state.webmcp.registeredTools.length} tools registered`;
  }

  function renderConsoleShell() {
    return `
      ${topNavMarkup()}
      <div class="console-shell">
        <aside class="left-nav">
          <h1>Admin Console</h1>
          <p class="subtitle">WebMCP Demo</p>
          <nav>
            ${navGroups
              .map(
                (group) => `
                <section class="nav-group">
                  ${group.label ? `<h2 class="nav-group-title">${escapeHtml(group.label)}</h2>` : ""}
                  ${group.items
                    .map(
                      (item) => `
                        <button data-nav-page="${escapeHtml(item.id)}" class="${item.id === state.activePage ? "active-nav-item" : ""}">${escapeHtml(item.title)}</button>
                      `
                    )
                    .join("")}
                </section>
              `
              )
              .join("")}
          </nav>
        </aside>

        <main class="main-view">
          ${authHeaderMarkup()}

          <header class="main-header">
            <div>
              <p class="eyebrow">Current Page</p>
              <h2>${escapeHtml(pageLabel(state.activePage))}</h2>
            </div>
            <div class="status-pill">${escapeHtml(webmcpStatusMarkup())}</div>
          </header>

          ${pageContentMarkup(state.activePage)}

          <section class="panel output-panel">
            <h2>Tool Output</h2>
            <pre id="tool-output">Run a tool to see JSON-like text output.</pre>
          </section>
        </main>

        <aside class="tools-pane">
          <header>
            <h2>WebMCP Tools</h2>
            <p>Registered with document.modelContext for ${escapeHtml(pageLabel(state.activePage))}.</p>
            <p class="registered-list">${escapeHtml(state.webmcp.registeredTools.join(" | ") || "No registered tools yet")}</p>
          </header>
          <div class="tool-list">
            ${renderToolsMarkup()}
          </div>
          <section class="activity-log">
            <h3>Recent Activity</h3>
            <ul>
              ${state.activity
                .map((entry) => `<li><strong>${escapeHtml(entry.tool)}</strong><span>${escapeHtml(entry.at)}</span><p>${escapeHtml(entry.result)}</p></li>`)
                .join("")}
            </ul>
          </section>
        </aside>
      </div>
    `;
  }

  return {
    loginPageMarkup,
    renderConsoleShell
  };
}
