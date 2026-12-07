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
- `console.open_page` and `console.select_environment` are always registered while signed in.
- Navigating pages unregisters the old page's tools by aborting their `AbortController`, then registers the new page's tools and signals agents with `document.modelContext.waitForToolsUntil()`.
- Each tool is defined using the `ModelContextTool` shape (name, title, description, inputSchema, optional outputSchema, execute, annotations).
- `execute(input, { signal })` returns JSON-serializable data. Expected failures are returned as `{ ok: false, error }` payloads (thrown error messages don't reach the agent); only cancellation is re-thrown.
- Tools are unregistered on sign-out and re-registered after sign-in.

## Tool reference

| Tool | PingCLI equivalent | Read-only |
|---|---|---|
| `console.open_page` | — | yes |
| `console.select_environment` | — | yes |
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

Tools for deployments, feature flags, rollback, cluster scaling, secret rotation, and maintenance mode from earlier versions have been removed: those are not PingOne Admin Console or PingOne API operations.

## About a future server

- This current Console is static and can run from Pages.
- If you later add backend-only tools or data APIs, host that server separately and call it from the UI.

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
4. Ensure requested scopes are allowed for the client.

After callback, the app exchanges the code at `https://auth.pingone.com/<envId>/as/token` and stores token data in localStorage.
