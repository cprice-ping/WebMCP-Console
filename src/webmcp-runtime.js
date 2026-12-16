// WebMCP runtime for the PingOne Admin Console.
//
// Targets the current WebMCP draft (Web Machine Learning CG Report,
// 4 December 2026):
//
//   - Tools live on `document.modelContext` (navigator.modelContext was
//     removed in Chromium 150).
//   - There is no unregisterTool(): each registration carries an
//     AbortSignal; aborting it unregisters the tool.
//   - registerTool() resolves asynchronously; SPAs should hand the
//     registration promise to waitForToolsUntil() so agents wait for
//     dynamic registration to settle.
//   - execute(input, { signal }) must return JSON-serializable data.
//     Thrown error messages do NOT reach the agent (only a generic
//     "tool rejected"), so expected failures are returned as
//     { ok: false, error } payloads instead of exceptions. Only
//     cancellation (AbortError) is re-thrown.
//   - Tool names: 1-128 chars, ASCII alphanumerics plus _ - .

const PAGES = {
  overview: "Overview",
  users: "Users",
  populations: "Populations",
  applications: "Applications",
  environments: "Environments"
};

// Tool templates follow the WebMCP ModelContextTool dictionary:
// name / title / description / inputSchema / outputSchema? / annotations /
// execute (execute is added by the registry). Descriptions say when to use a
// tool rather than repeating the parameter list — that lives in inputSchema.

const OPEN_PAGE_TOOL = {
  name: "console.open_page",
  title: "Open console page",
  description: "Navigate the Admin Console. Call this before tools that are scoped to a page.",
  inputSchema: {
    type: "object",
    properties: {
      page: {
        type: "string",
        enum: Object.keys(PAGES),
        description: "Console page to open."
      }
    },
    required: ["page"],
    additionalProperties: false
  },
  annotations: { readOnlyHint: true }
};

const SELECT_ENVIRONMENT_TOOL = {
  name: "console.select_environment",
  title: "Select environment",
  description: "Switch the active PingOne environment by ID or name. Subsequent environment-scoped tools run against it.",
  inputSchema: {
    type: "object",
    properties: {
      environment: {
        type: "string",
        description: "Environment ID (preferred) or environment name."
      }
    },
    required: ["environment"],
    additionalProperties: false
  },
  annotations: { readOnlyHint: true }
};

const LOGOUT_TOOL = {
  name: "console.logout",
  title: "Sign out and destroy the session",
  description: "Sign out of this console. Destroys the broker/local session, requests PingOne token revocation, unregisters every console tool, and exposes only ciba_login/auth_status. An interactive browser_oidc session additionally redirects the tab through PingOne's OIDC end-session endpoint to clear the hosted IdP session; CIBA stays non-navigational. A fresh login is required for further operations.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: false, consequentialHint: true }
};

const userListOutputSchema = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    error: { type: "string" },
    count: { type: "number" },
    users: { type: "array", items: { type: "object" } }
  },
  required: ["ok"]
};

const populationListOutputSchema = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    error: { type: "string" },
    count: { type: "number" },
    populations: { type: "array", items: { type: "object" } }
  },
  required: ["ok"]
};

const applicationListOutputSchema = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    error: { type: "string" },
    count: { type: "number" },
    applications: { type: "array", items: { type: "object" } }
  },
  required: ["ok"]
};

const environmentListOutputSchema = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    error: { type: "string" },
    count: { type: "number" },
    environments: { type: "array", items: { type: "object" } }
  },
  required: ["ok"]
};

const auditListOutputSchema = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    error: { type: "string" },
    count: { type: "number" },
    has_more: { type: "boolean" },
    next_cursor: { type: "string" },
    activities: { type: "array", items: { type: "object" } }
  },
  required: ["ok"]
};

// Environment-wide tools belong on EVERY page: agents must be able to list
// environments and review audit activity without first navigating away.
const ENVIRONMENT_TOOL_TEMPLATES = [
  {
    name: "env.list",
    title: "List environments",
    description: "List the PingOne environments this sign-in can administer, with type, region, and license.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    outputSchema: environmentListOutputSchema,
    annotations: { readOnlyHint: true }
  },
  {
    name: "env.create",
    title: "Create environment",
    description: "Create a new PingOne environment in the organization. Production environments are long-lived; prefer SANDBOX for testing.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Environment name." },
        description: { type: "string" },
        region: {
          type: "string",
          enum: ["NA", "EU", "CA", "AP"],
          description: "PingOne region. Defaults to NA."
        },
        type: {
          type: "string",
          enum: ["SANDBOX", "PRODUCTION"],
          description: "Environment type. Defaults to SANDBOX."
        }
      },
      required: ["name"],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, consequentialHint: true }
  },
  {
    name: "audit.search",
    title: "Review audit activity",
    description: "Review PingOne audit events in the active environment for sign-in history, configuration changes, and troubleshooting. Filter by time range and/or event type (for example USER.CREATED, USER.UPDATED, PASSWORD.CHECK_FAILED); omit filters for the latest events. Each page returns at most 200 events; when has_more is true, repeat with next_cursor and the same filters to collect the full range.",
    inputSchema: {
      type: "object",
      properties: {
        since: {
          type: "string",
          description: "Optional inclusive start as an ISO 8601 date or timestamp, e.g. 2026-12-01T00:00:00Z. If until is omitted, the query runs through now."
        },
        until: {
          type: "string",
          description: "Optional exclusive end as an ISO 8601 date or timestamp. If since is omitted, the query starts just under two years earlier (PingOne's maximum filter range)."
        },
        eventType: {
          type: "string",
          description: "Optional exact PingOne audit action type, e.g. USER.CREATED or PASSWORD.CHECK_FAILED."
        },
        limit: {
          type: "number",
          description: "Maximum events per page (1-200, PingOne's page maximum). Defaults to 25. Use next_cursor for further pages."
        },
        cursor: {
          type: "string",
          description: "Optional next_cursor from a previous audit.search response. Repeat the same time/type filters with it."
        }
      },
      additionalProperties: false
    },
    outputSchema: auditListOutputSchema,
    annotations: { readOnlyHint: true }
  }
];

const CONTEXT_TOOL_TEMPLATES = {
  users: [
    {
      name: "user.search",
      title: "Search users",
      description: "Search users in the active environment by username, email, or name substring. Returns user records with their IDs.",
      inputSchema: {
        type: "object",
        properties: {
          search: {
            type: "string",
            description: "Case-insensitive substring matched against username, email, and name. Omit to list all users."
          },
          limit: {
            type: "number",
            description: "Maximum users to return (1-100). Defaults to 25."
          }
        },
        additionalProperties: false
      },
      outputSchema: userListOutputSchema,
      annotations: { readOnlyHint: true }
    },
    {
      name: "user.create",
      title: "Create user",
      description: "Create a directory user in the active environment. If no populationId is given, the environment's first population is used.",
      inputSchema: {
        type: "object",
        properties: {
          username: { type: "string", description: "Unique username (required)." },
          email: { type: "string" },
          givenName: { type: "string" },
          familyName: { type: "string" },
          populationId: {
            type: "string",
            description: "Population ID to place the user in. Omit to use the environment's first population."
          }
        },
        required: ["username"],
        additionalProperties: false
      },
      annotations: { readOnlyHint: false }
    },
    {
      name: "user.set_enabled",
      title: "Enable or disable user",
      description: "Enable or disable a user account. Disabled users cannot authenticate; pass enabled=false to lock an account out.",
      inputSchema: {
        type: "object",
        properties: {
          userId: { type: "string", description: "User ID from user.search." },
          enabled: { type: "boolean", description: "true to enable the account, false to disable it." }
        },
        required: ["userId", "enabled"],
        additionalProperties: false
      },
      annotations: { readOnlyHint: false, consequentialHint: true }
    },
    {
      name: "user.reset_mfa",
      title: "Reset user MFA",
      description: "Delete all MFA devices registered to a user so they must re-enroll at their next sign-on.",
      inputSchema: {
        type: "object",
        properties: {
          userId: { type: "string", description: "User ID from user.search." }
        },
        required: ["userId"],
        additionalProperties: false
      },
      annotations: { readOnlyHint: false, consequentialHint: true }
    }
  ],
  populations: [
    {
      name: "population.list",
      title: "List populations",
      description: "List user populations in the active environment, including user counts. A population ID can be passed to user.create.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      outputSchema: populationListOutputSchema,
      annotations: { readOnlyHint: true }
    },
    {
      name: "population.create",
      title: "Create population",
      description: "Create a user population in the active environment.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: "Population name." },
          description: { type: "string" }
        },
        required: ["name"],
        additionalProperties: false
      },
      annotations: { readOnlyHint: false }
    }
  ],
  applications: [
    {
      name: "app.search",
      title: "Search applications",
      description: "Search application connections in the active environment by name, type, or protocol substring.",
      inputSchema: {
        type: "object",
        properties: {
          search: {
            type: "string",
            description: "Case-insensitive substring matched against name, type, and protocol. Omit to list all applications."
          },
          limit: {
            type: "number",
            description: "Maximum applications to return (1-100). Defaults to 25."
          }
        },
        additionalProperties: false
      },
      outputSchema: applicationListOutputSchema,
      annotations: { readOnlyHint: true }
    },
    {
      name: "app.get",
      title: "Get application",
      description: "Read one application's full configuration: redirect URIs, grant types, token endpoint auth method, and enabled state.",
      inputSchema: {
        type: "object",
        properties: {
          application: {
            type: "string",
            description: "Application ID (preferred) or application name."
          }
        },
        required: ["application"],
        additionalProperties: false
      },
      annotations: { readOnlyHint: true }
    },
    {
      name: "app.create_oidc_web_app",
      title: "Create OIDC application",
      description: "Create an OpenID Connect application and grant it scopes in one operation. Defaults to a single-page app using authorization code + PKCE with the openid, profile, and email scopes. Includes redirect URI and origin validation.",
      inputSchema: {
        type: "object",
        properties: {
          appName: { type: "string", description: "Application display name." },
          redirectUri: {
            type: "string",
            description: "Absolute redirect URI to register on the new application (must be http://localhost or https)."
          },
          postLogoutRedirectUri: { type: "string" },
          appType: {
            type: "string",
            enum: ["SINGLE_PAGE_APP", "WEB_APP"],
            description: "Defaults to SINGLE_PAGE_APP."
          },
          tokenEndpointAuthMethod: {
            type: "string",
            enum: ["NONE", "CLIENT_SECRET_BASIC", "CLIENT_SECRET_POST"],
            description: "Defaults to NONE for SINGLE_PAGE_APP and CLIENT_SECRET_BASIC for WEB_APP."
          },
          scopesCsv: {
            type: "string",
            description: "Comma-separated resource scope names to grant, for example: openid,profile,email. Defaults to openid,profile,email."
          }
        },
        required: ["appName", "redirectUri"],
        additionalProperties: false
      },
      annotations: { readOnlyHint: false }
    },
    {
      name: "app.set_enabled",
      title: "Enable or disable application",
      description: "Enable or disable an application connection. Disabled applications reject new sign-on attempts.",
      inputSchema: {
        type: "object",
        properties: {
          application: {
            type: "string",
            description: "Application ID (preferred) or application name."
          },
          enabled: { type: "boolean", description: "true to enable the application, false to disable it." }
        },
        required: ["application", "enabled"],
        additionalProperties: false
      },
      annotations: { readOnlyHint: false, consequentialHint: true }
    }
  ]
};

// Sign-in tools for agent-only contexts. A redirect-based sign-in would need
// this tab to navigate; when an agent drives a headless or ephemeral tab,
// navigation destroys it. ciba_login inverts the burden: the authorization server pushes
// the approval to the person's device (PingOne Verify push / email magic
// link); the tab never navigates and only polls auth_status. Both tools are
// registered while signed OUT and unregistered once a session exists.
const CIBA_LOGIN_TOOL = {
  name: "ciba_login",
  title: "CIBA sign-in (push approval)",
  description: "Sign the user in WITHOUT navigating this tab — safe in any context, including headless automation where a redirect would destroy the tab. The authorization server pushes an approval request to the person's device (a notification they approve; an email with a link is also sent). email is REQUIRED — it identifies whose device receives the approval (ask the person in chat). After calling this, poll auth_status { request_id } until it returns approved. Only usable when signed out.",
  inputSchema: {
    type: "object",
    properties: {
      email: {
        type: "string",
        description: "The person's account email address. Ask the user for it in chat; the approval request is pushed to that person's device."
      }
    },
    required: ["email"],
    additionalProperties: false
  }
};

const AUTH_STATUS_TOOL = {
  name: "auth_status",
  title: "Auth status / poll CIBA approval",
  description: "Without request_id: reports the current tab session ({ signed_in, auth_mode }). With request_id: polls a pending CIBA approval from ciba_login — returns pending (with retry_after), approved (session established), expired, or denied. Polling cadence: honor retry_after (never poll faster) — a human is acting on a device; decisions take tens of seconds. If still pending after ~2 minutes, stop polling and report that the human did not respond.",
  inputSchema: {
    type: "object",
    properties: {
      request_id: {
        type: "string",
        description: "The request_id returned by ciba_login. Omit to check the tab's current session."
      }
    },
    additionalProperties: false
  }
};

const SIGNOUT_TOOLS = [CIBA_LOGIN_TOOL, AUTH_STATUS_TOOL];

const ALWAYS_ON_TOOLS = [OPEN_PAGE_TOOL, SELECT_ENVIRONMENT_TOOL, LOGOUT_TOOL, ...ENVIRONMENT_TOOL_TEMPLATES];

// PingOne sidebar structure: Directory (Users, Populations),
// Connections (Applications), plus org-level Environments.
export const NAV_GROUPS = [
  { label: "", items: [{ id: "overview", title: "Overview" }] },
  {
    label: "Directory",
    items: [
      { id: "users", title: "Users" },
      { id: "populations", title: "Populations" }
    ]
  },
  {
    label: "Connections",
    items: [{ id: "applications", title: "Applications" }]
  },
  {
    label: "Environment",
    items: [{ id: "environments", title: "Environments" }]
  }
];

function findToolTemplate(name) {
  if (ALWAYS_ON_TOOLS.some((tool) => tool.name === name)) {
    return ALWAYS_ON_TOOLS.find((tool) => tool.name === name);
  }
  const allContextTools = Object.values(CONTEXT_TOOL_TEMPLATES).flat();
  return allContextTools.find((tool) => tool.name === name) || null;
}

export function pageLabel(pageId) {
  return PAGES[pageId] || "Unknown";
}

export class WebMCPToolRegistry {
  constructor({ getPage, setPage, getEnvironments, setEnvironment, toolHandlers, signoutToolHandlers, logoutHandler, isAuthenticated, onRegisteredSetChange }) {
    this.getPage = getPage;
    this.setPage = setPage;
    this.getEnvironments = getEnvironments;
    this.setEnvironment = setEnvironment;
    this.toolHandlers = toolHandlers || {};
    this.signoutToolHandlers = signoutToolHandlers || {};
    this.logoutHandler = logoutHandler || null;
    this.isAuthenticated = isAuthenticated || (() => false);
    this.onRegisteredSetChange = onRegisteredSetChange;
    this.modelContext = null;
    this.alwaysOnController = null;
    this.alwaysOnRegistered = [];
    this.pageToolsController = null;
    this.signoutToolsController = null;
    this.signoutToolsRegistered = [];
    this.registeredTools = [];
  }

  initialize() {
    this.modelContext =
      typeof document !== "undefined" && "modelContext" in document
        ? document.modelContext
        : null;
    return {
      supported: Boolean(this.modelContext),
      transport: "document.modelContext"
    };
  }

  getDesiredTemplates() {
    const page = this.getPage();
    if (!this.isAuthenticated()) {
      return SIGNOUT_TOOLS;
    }
    return [...ALWAYS_ON_TOOLS, ...(CONTEXT_TOOL_TEMPLATES[page] || [])];
  }

  listCurrentTools() {
    return this.getDesiredTemplates();
  }

  toWebMCPTool(template) {
    return {
      name: template.name,
      title: template.title,
      description: template.description,
      inputSchema: template.inputSchema,
      ...(template.outputSchema ? { outputSchema: template.outputSchema } : {}),
      annotations: template.annotations,
      execute: (input = {}, { signal } = {}) => this.executeTool(template.name, input, signal)
    };
  }

  notifyRegisteredSetChange() {
    if (typeof this.onRegisteredSetChange === "function") {
      this.onRegisteredSetChange([...this.registeredTools].sort());
    }
  }

  async registerSet(templates, controller) {
    const results = await Promise.allSettled(
      templates.map((template) =>
        this.modelContext.registerTool(this.toWebMCPTool(template), {
          signal: controller.signal
        })
      )
    );
    // Duplicate names reject with InvalidStateError; keep only registrations
    // that actually took effect.
    return results
      .map((result, index) => (result.status === "fulfilled" ? templates[index].name : null))
      .filter(Boolean);
  }

  // Always-on tools live on one long-lived controller; page tools are managed
  // separately so page navigation only re-registers the page's own set.
  // Signed-out state exposes only the CIBA sign-in tools instead.
  async registerAll() {
    if (!this.modelContext) {
      return;
    }
    this.alwaysOnController?.abort();
    this.pageToolsController?.abort();
    this.alwaysOnRegistered = [];

    if (!this.isAuthenticated()) {
      await this.registerSignoutTools();
      return;
    }

    this.alwaysOnController = new AbortController();
    const registration = this.registerSet(ALWAYS_ON_TOOLS, this.alwaysOnController);
    this.modelContext.waitForToolsUntil?.(registration);
    this.alwaysOnRegistered = await registration;
    await this.syncToolsForCurrentPage();
  }

  // ciba_login + auth_status are the only tools visible while signed out.
  async registerSignoutTools() {
    if (!this.modelContext) {
      return;
    }
    this.signoutToolsController?.abort();
    this.pageToolsController?.abort();
    await Promise.resolve();
    const controller = new AbortController();
    this.signoutToolsController = controller;

    const registration = this.registerSet(SIGNOUT_TOOLS, controller);
    this.modelContext.waitForToolsUntil?.(registration);
    this.signoutToolsRegistered = await registration;
    this.registeredTools = [...this.signoutToolsRegistered];
    this.notifyRegisteredSetChange();
  }

  // Swap sign-out tools for the full signed-in set (or vice versa) when
  // authentication state changes.
  async syncForAuthState() {
    if (!this.modelContext) {
      return;
    }
    if (!this.isAuthenticated()) {
      // Drop the signed-in tool set before exposing the CIBA pair — including
      // the long-lived always-on registrations, which have their own controller.
      this.alwaysOnController?.abort();
      this.alwaysOnController = null;
      this.alwaysOnRegistered = [];
      await this.registerSignoutTools();
      return;
    }
    this.signoutToolsController?.abort();
    await Promise.resolve();
    this.signoutToolsRegistered = [];
    await this.registerAll();
  }

  // Page-scoped tools: abort the previous controller (which unregisters those
  // tools per the spec), then register the new page's tools on a fresh signal.
  async syncToolsForCurrentPage() {
    if (!this.modelContext || !this.isAuthenticated()) {
      return;
    }
    this.pageToolsController?.abort();
    await Promise.resolve(); // let abort-driven unregistration run before re-registering names
    const controller = new AbortController();
    this.pageToolsController = controller;

    const templates = CONTEXT_TOOL_TEMPLATES[this.getPage()] || [];
    const registration = this.registerSet(templates, controller);
    this.modelContext.waitForToolsUntil?.(registration);
    const pageToolNames = await registration;

    this.registeredTools = [...this.alwaysOnRegistered, ...pageToolNames];
    this.notifyRegisteredSetChange();
  }

  // Called on sign-out: drop all console tools and expose only the CIBA
  // sign-in pair so an agent can sign back in.
  async unregisterAll() {
    this.alwaysOnController?.abort();
    this.pageToolsController?.abort();
    this.alwaysOnController = null;
    this.pageToolsController = null;
    this.alwaysOnRegistered = [];
    this.registeredTools = [];
    this.notifyRegisteredSetChange();
    await this.registerSignoutTools();
  }

  async executeTool(name, args = {}, signal = undefined) {
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new DOMException("Tool execution aborted", "AbortError");
    }
    try {
      return await this.runTool(name, args, signal);
    } catch (error) {
      if (signal?.aborted || error?.name === "AbortError") {
        // Cancellation is reported as a rejection, not a payload.
        throw error;
      }
      // Expected failures (bad input, API 4xx) come back as data so the agent
      // can read and react to the message.
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async runTool(name, args, signal) {
    if (name === LOGOUT_TOOL.name) {
      return typeof this.logoutHandler === "function"
        ? this.logoutHandler(args, signal)
        : { ok: false, error: "Sign-out is not configured in this console." };
    }
    if (name === CIBA_LOGIN_TOOL.name) {
      const handler = this.signoutToolHandlers["ciba_login"];
      return typeof handler === "function" ? handler(args, signal) : { ok: false, error: "CIBA sign-in is not configured in this console." };
    }
    if (name === AUTH_STATUS_TOOL.name) {
      const handler = this.signoutToolHandlers["auth_status"];
      return typeof handler === "function" ? handler(args, signal) : { ok: false, error: "CIBA status polling is not configured in this console." };
    }
    if (name === OPEN_PAGE_TOOL.name) {
      return this.runOpenPage(args);
    }
    if (name === SELECT_ENVIRONMENT_TOOL.name) {
      return this.runSelectEnvironment(args);
    }

    const page = this.getPage();
    const onCurrentPage = (CONTEXT_TOOL_TEMPLATES[page] || []).some((template) => template.name === name);
    const isAlwaysOn = ALWAYS_ON_TOOLS.some((template) => template.name === name);
    if (!onCurrentPage && !isAlwaysOn) {
      const ownerPages = Object.keys(CONTEXT_TOOL_TEMPLATES).filter((key) =>
        CONTEXT_TOOL_TEMPLATES[key].some((template) => template.name === name)
      );
      return {
        ok: false,
        error: ownerPages.length
          ? `Tool '${name}' is scoped to the ${ownerPages.map(pageLabel).join(" / ")} page. Call console.open_page with page='${ownerPages[0]}' first.`
          : `Tool '${name}' is not available in this console.`
      };
    }

    const handler = this.toolHandlers[name];
    if (typeof handler !== "function") {
      return { ok: false, error: `Tool '${name}' has no handler in this console.` };
    }
    return handler(args, signal);
  }

  runOpenPage(args) {
    const page = String(args.page || "");
    if (!Object.prototype.hasOwnProperty.call(PAGES, page)) {
      return {
        ok: false,
        error: `Unknown page '${args.page}'. Valid pages: ${Object.keys(PAGES).join(", ")}.`
      };
    }
    this.setPage(page);
    const navigation = this.syncToolsForCurrentPage();
    this.modelContext?.waitForToolsUntil?.(navigation);
    return {
      ok: true,
      message: `Opened ${pageLabel(page)}.`,
      data: {
        page,
        tools: (CONTEXT_TOOL_TEMPLATES[page] || []).map((tool) => tool.name)
      }
    };
  }

  runSelectEnvironment(args) {
    const environments = this.getEnvironments ? this.getEnvironments() : [];
    const needle = String(args.environment || "").trim().toLowerCase();
    if (!needle) {
      return {
        ok: false,
        error: "Pass an environment ID or name.",
        available: environments.map((e) => e.name)
      };
    }
    const match =
      environments.find((e) => String(e.id).toLowerCase() === needle) ||
      environments.find((e) => String(e.name).toLowerCase() === needle) ||
      environments.find((e) => String(e.name).toLowerCase().startsWith(needle)) ||
      environments.find((e) => String(e.name).toLowerCase().includes(needle));
    if (!match) {
      return {
        ok: false,
        error: `No environment matching '${args.environment}'.`,
        available: environments.map((e) => e.name)
      };
    }
    this.setEnvironment(match.id);
    return {
      ok: true,
      message: `Active environment is now ${match.name}.`,
      data: { id: match.id, name: match.name, type: match.type }
    };
  }

  // In-page demo runner: calls the same executor the agent would get.
  async invokeToolForDemo(name, args = {}) {
    if (!findToolTemplate(name) && !SIGNOUT_TOOLS.some((tool) => tool.name === name)) {
      return { ok: false, error: `Unknown tool '${name}'.` };
    }
    return this.executeTool(name, args);
  }
}
