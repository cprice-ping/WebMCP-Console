# WebMCP Admin Console Demo

A browser demo of a PingOne Admin Console wired to [WebMCP](https://webmachinelearning.github.io/webmcp/) (Draft Community Group Report): client-side tools exposed to AI agents through `document.modelContext`.

- PingOne-style sidebar: Overview, Directory (Users, Populations), Connections (Applications), Environments
- A common WebMCP tool that opens pages: `console.open_page`
- Context-relevant tools that appear dynamically based on the active page
- Runtime registration through the WebMCP API: `document.modelContext.registerTool()` with an `AbortSignal` per page-scoped tool (there is no `unregisterTool()` — abort the signal to unregister)
- All tools operate on real PingOne Admin API resources using the signed-in user's OIDC access token

## GitHub Pages Deployment

Yes, this Console UI can be hosted on GitHub Pages.

1. Push this repo to GitHub with default branch `main`.
2. In GitHub, go to **Settings > Pages**.
3. Set **Source** to **GitHub Actions**.
4. Push to `main` and the workflow in `.github/workflows/deploy-pages.yml` will build and deploy `dist/`.

The Vite base path is configured in `vite.config.js` to use the repository name automatically on CI.

For local builds that target root (`/`) instead of a repo subpath, run:

```bash
VITE_BASE_PATH=/ npm run build
```

## Run

```bash
npm install
npm run dev
```

Then open the local Vite URL.

## Build

```bash
npm run build
```

## Notes on WebMCP behavior

- If `document.modelContext` is available (secure context + compliant browser), tools are registered using the spec API. `navigator.modelContext` was removed in Chromium 150; this app targets the current draft instead.
- `console.open_page`, `console.select_environment`, `console.logout`, `env.list`, `env.create`, and `audit.search` are always registered while signed in — on every page.
- Navigating pages unregisters the old page's tools by aborting their `AbortController`, then registers the new page's tools and signals agents with `document.modelContext.waitForToolsUntil()`.
- Each tool is defined using the `ModelContextTool` shape (name, title, description, inputSchema, optional outputSchema, execute, annotations).
- `execute(input, { signal })` returns JSON-serializable data. Expected failures are returned as `{ ok: false, error }` payloads (thrown error messages don't reach the agent); only cancellation is re-thrown.
- Tools are unregistered on sign-out and re-registered after sign-in.

## Tool reference

| Tool | PingCLI equivalent | Read-only |
|---|---|---|
| `console.open_page` | — | yes |
| `console.select_environment` | — | yes |
| `console.logout` | — | no |
| `user.search` | `pingcli pingone users list --environment-id` | yes |
| `user.create` | `pingcli pingone users create --population-id` | no |
| `user.set_enabled` | (PUT `.../users/{id}/enabled`) | no |
| `user.reset_mfa` | `pingcli pingone mfa …` device delete | no |
| `population.list` | `pingcli pingone populations list` | yes |
| `population.create` | `pingcli pingone populations create` | no |
| `app.search` | `pingcli pingone applications list` | yes |
| `app.get` | `pingcli pingone applications get` | yes |
| `app.create_oidc_web_app` | `pingcli pingone applications create` + `applications grants create` | no |
| `app.set_enabled` | `pingcli pingone applications update` | no |
| `env.list` | `pingcli pingone environments list` | yes |
| `env.create` | `pingcli pingone environments create` | no |
| `audit.search` | (GET `.../environments/{id}/activities`) | yes |

`audit.search` returns up to 200 events per page. When `has_more` is true, pass the returned `next_cursor` with the same filters to retrieve the next page — large ranges are never silently truncated.

Tools for deployments, feature flags, rollback, cluster scaling, secret rotation, and maintenance mode from earlier versions have been removed: those are not PingOne Admin Console or PingOne API operations.

## Agent sign-in with CIBA (`ciba_login`)

The OIDC redirect needs this tab to navigate — which destroys a headless or ephemeral tab an agent may be driving. The `ciba_login` tool inverts that: the authorization server pushes the approval to the person's device, and the tab never navigates.

- `ciba_login { email }` (signed out only) — starts a CIBA backchannel authorization through the broker (`server/`), which calls `/as/cibaAuthorization` with the confidential CIBA client. The person gets a PingOne Verify push (plus an email magic link) and approves; the agent polls `auth_status { request_id }` honoring `retry_after` until `approved`, then the session is established automatically.
- `auth_status { request_id? }` — without `request_id`: reports the current session. With one: polls the pending ceremony (`pending` / `approved` / `denied` / `expired`).
- While signed out, the console registers ONLY these two tools; after sign-in they're unregistered and the console tool set appears. Sign-out swaps them back.
- Sessions established this way carry `auth_mode: "ciba"` and only an opaque `brokerToken` — not the CIBA client's PingOne bearer tokens.

The broker holds the client secret, `auth_req_id`, and PingOne token set server-side. While the approval is pending the tab only sees a random `request_id`; after approval, one-time session establishment returns an opaque broker session plus display-safe profile claims. Run it from `server/` (`cp .env.example .env`, fill in the CIBA client credentials, `npm install && npm start`, or `docker-compose up --build`).

### Capability confinement (CIBA sessions)

For CIBA-backed sessions, the broker is a **BFF capability gateway**, not a PingOne proxy:

- Every console workflow calls `POST /api/operations/:operation` with the opaque broker credential.
- The broker accepts only a fixed operation vocabulary (`users.list`, `applications.create`, `audit.activities.list`, etc.) with validated inputs. Callers cannot supply arbitrary PingOne URLs, paths, or HTTP methods.
- PingOne bearer tokens remain in `server/session-store.js` and are attached only by the broker's server-to-server API client.
- Agent or human code that bypasses WebMCP can still invoke the same narrow broker operations, but it cannot take the broker credential directly to PingOne or reach any additional PingOne capability.
- `console.logout` calls `POST /api/auth/logout` to destroy the server-side session, in addition to removing the browser's local copy.

This containment applies to **CIBA sessions**. The legacy browser-side OIDC Authorization Code + PKCE path still receives a PingOne token in the SPA and calls the Admin SDK directly; treat that path as a direct-token browser session, not broker-confined.

Both CIBA auth/operation routing and browser-session shape are covered by `npm test`, including assertions that access, ID, and refresh tokens never appear in broker responses.

### k8s deploy (broker)

Manifests apply to your current kubectl context's default namespace.

```bash
# Config
kubectl apply -f server/k8s/configmap.yaml

# Secret (imperatively — never commit real values)
kubectl create secret generic consoleapi-secrets \
  --from-literal=HEADLESS_CLIENT_ID=<CIBA client_id> \
  --from-literal=HEADLESS_CLIENT_SECRET=<CIBA client secret>

# Build and push your image
docker build -t pricecs/webmcp-console-api:latest server/
docker push pricecs/webmcp-console-api:latest

# The rest
kubectl apply -f server/k8s/deployment.yaml
kubectl apply -f server/k8s/service.yaml
kubectl apply -f server/k8s/ingress.yaml
```

The ingress host is `webmcp-consoleapi.ping-devops.com` — which is also the default `CIBA_BROKER_BASE` in `index.html`. Adjust both together if you use a different hostname, and make sure `ALLOWED_ORIGIN` in the deployment includes your Pages URL.

### PingOne configuration (Administrators environment)

1. **OIDC SPA client** ("WebMCP-Console - SPA") — Authorization Code + PKCE, redirect URIs for the Pages URL and localhost.
2. **CIBA client** ("WebMCP-Console - CIBA") — confidential (`CLIENT_SECRET_BASIC`) with the **CIBA grant** enabled; no redirect URIs. Its client secret goes in `server/.env`.
3. **DaVinci flow** ("WebMCP-Console -- CIBA (Login)") — a CIBA-flow (Settings → CIBA Flow toggle) ending in **Return CIBA Success / Return CIBA Error** connectors: `findUser(loginHint)` → OOB start → email magic link → OOB continue → Recognize `authenticateUser` push → success/error.
4. **DaVinci app + flow policy** ("WebMCP Console" / "WebMCP - CIBA (Login)", trigger AUTHENTICATION + CIBA) — assigned to the CIBA OIDC client's flow policy.
5. **openid resource grant** — the CIBA client is granted `openid`, `profile`, `email` scopes.

One remaining manual step: the PingOne Notifications DaVinci connector instance ("PingOne Notifications") needs a real **worker application client ID/secret** with the "Email Notification Sender" permission so the flow can email the magic link — configure it in the DaVinci connector UI.

## Backend architecture

The Console UI remains static and runs from Pages. The separately hosted broker owns CIBA authentication, server-side PingOne credentials, and the fixed operation endpoints used by CIBA-backed tools. Its session map is in-memory: run one replica, or replace the store with shared durable session storage before scaling horizontally.

## PingOne OIDC Login (new)

The app now includes a browser-side OIDC Authorization Code + PKCE login flow.

When you click **Login with PingOne**, it builds the authorize URL using:

- EnvID: `https://auth.pingone.com/<envId>/as/authorize`
- ClientID: your OIDC SPA application client ID
- Redirect URI: current page URL (for example `https://cprice-ping.github.io/WebMCP-Console/`)

### PingOne app configuration checklist

1. Create or use an OIDC application configured as a public SPA client.
2. Enable Authorization Code with PKCE.
3. Add the redirect URI for your deployed page exactly:
	`https://cprice-ping.github.io/WebMCP-Console/`
4. Use `openid` for the identity handshake; `profile` and `email` are only used to populate the signed-in user display. There are no PingOne Admin API scopes to configure on the OIDC application.

The signed-in user needs the appropriate **PingOne delegated-admin role assignments** on the organization/environment they will manage. The Admin resource server authorizes requests by resolving the admin-role bindings and organization/environment scope configured for the token's `sub`, not by reading scopes from the token or application configuration. Adding scopes to the OIDC application cannot unlock admin operations.

For example, directory administration (users, populations, and enabling/disabling accounts), application management, MFA device administration, and organization/environment creation are separate role-governed operations. Start with a delegated admin rather than a normal end-user account. A user with insufficient roles can still sign in, but affected API calls return `403` errors in the console.

After callback, the app exchanges the code at `https://auth.pingone.com/<envId>/as/token` and stores token data in localStorage. No worker `CLIENT_CREDENTIALS` token is involved in this SPA flow: worker applications have their own role assignments independent of a user `sub`.
