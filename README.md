# WebMCP Admin Console Demo

A browser demo of a PingOne Admin Console wired to [WebMCP](https://webmachinelearning.github.io/webmcp/) (Draft Community Group Report): client-side tools exposed to AI agents through `document.modelContext`.

- PingOne-style sidebar: Overview, Directory (Users, Populations), Connections (Applications), Environments
- A common WebMCP tool that opens pages: `console.open_page`
- Context-relevant tools that appear dynamically based on the active page
- Runtime registration through the WebMCP API: `document.modelContext.registerTool()` with an `AbortSignal` per page-scoped tool (there is no `unregisterTool()` — abort the signal to unregister)
- All tools operate on real PingOne Admin API resources through the CIBA broker's closed operation vocabulary; PingOne tokens stay server-side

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

## Sign-in journeys

The console offers **two broker-backed sign-in journeys**: interactive browser OIDC + PKCE for humans, and CIBA for agents. A redirect-based sign-in requires this tab to navigate — which destroys a headless or ephemeral tab an agent may be driving. The `ciba_login` tool inverts that: the authorization server pushes the approval to the person's device, and the tab never navigates.

- `ciba_login { email }` (signed out only) — starts a CIBA backchannel authorization through the broker (`server/`), which calls `/as/cibaAuthorization` with the confidential CIBA client. The person gets a PingOne Verify push (plus an email magic link) and approves; the agent polls `auth_status { request_id }` honoring `retry_after` until `approved`, then the session is established automatically.
- `auth_status { request_id? }` — without `request_id`: reports the current session. With one: polls the pending ceremony (`pending` / `approved` / `denied` / `expired` / `error`).
- While signed out, the console registers ONLY these two tools; after sign-in they're unregistered and the console tool set appears. Sign-out swaps them back.
- Sessions established this way carry `authMode: "ciba"` in the stored session (the `auth_status` tool reports `auth_mode`) and only an opaque `brokerToken` — not the CIBA client's PingOne bearer tokens.

The broker holds the client secret, `auth_req_id`, and PingOne token set server-side. While the approval is pending the tab only sees a random `request_id`; after approval, one-time session establishment returns an opaque broker session plus display-safe profile claims. Run the broker from `server/` (`cp .env.example .env`, fill in the CIBA client credentials, `npm install && npm start`, or `docker-compose up --build`). For local dev, point the SPA at a local broker with `?broker=http://localhost:3000`; otherwise it defaults to the deployed ingress host.

## Interactive human sign-in (Authorization Code + PKCE)

The **Login with PingOne** button calls `POST /api/auth/oidc/start`. The broker generates and retains the PKCE verifier, one-time state, and nonce, then returns the PingOne authorization URL using the `BROWSER_CLIENT_ID`. Both authentication applications must be **PingOne Worker applications** for Admin API role inheritance/authorization; the interactive journey performs its PKCE code exchange with its Client ID and no client secret.

After PingOne redirects the tab back with `code` + `state`, the SPA sends those values to `POST /api/auth/oidc/complete`. The broker consumes the state, exchanges the code with the stored verifier, validates the ID-token nonce and audience, and returns the same opaque broker-session shape as CIBA. Neither the PKCE verifier nor the resulting PingOne tokens reach the browser.

The two authentication channels are recorded as `browser_oidc` and `ciba` for provenance/audit context. They are **not proof of human versus agent behavior** — security policy stays conservative for every browser and WebMCP-reachable session. Sensitive writes should use transaction-specific approval rather than trusting a browser-supplied actor label.

### Capability confinement (broker sessions)

The broker is a **BFF capability gateway**, not a PingOne proxy:

- Every console workflow calls `POST /api/operations/:operation` with the opaque broker credential.
- The broker accepts only a fixed operation vocabulary (`users.list`, `applications.create`, `audit.activities.list`, etc.) with validated inputs. Callers cannot supply arbitrary PingOne URLs, paths, or HTTP methods.
- PingOne bearer tokens remain in `server/session-store.js` and are attached only by the broker's server-to-server API client.
- Agent or human code that bypasses WebMCP can still invoke the same narrow broker operations, but it cannot take the broker credential directly to PingOne or reach any additional PingOne capability.
- `console.logout` calls `POST /api/auth/logout` to destroy the server-side session, in addition to removing the browser's local copy.

Both CIBA and interactive OIDC journeys terminate at the broker: the browser holds only a broker session credential and display-safe profile claims, and every console operation goes through the broker. There is no direct Admin API transport in the SPA.

### Logout (channel-specific)

Both channels destroy the server-side broker session immediately, clear the browser's local copy, and make best-effort RFC 7009 requests to `/as/revoke` for the refresh and access tokens. CIBA uses its confidential Worker client authentication; the interactive PKCE client uses its Client ID without a secret.

For an interactive `browser_oidc` session, the broker also returns a short-lived, one-time `end_session_path`. The SPA navigates to `/api/auth/logoff/redirect?state=…`, where the broker maps that opaque state to the server-held ID token and `302`-redirects to PingOne's advertised `/as/signoff` endpoint with `id_token_hint`, `post_logout_redirect_uri`, and `state`. The ID-token hint is never serialized into the WebMCP tool response or localStorage. On return, the SPA validates its pending logout state, removes it from the URL, and shows that console and PingOne logout completed. CIBA sessions never perform this navigation.

The Human Worker application must register the post-logout redirect URI. By default the broker uses `BROWSER_REDIRECT_URI`; set `BROWSER_POST_LOGOUT_REDIRECT_URI` if a separate value is required. This ends the PingOne-hosted OIDC session; any separate federated/upstream IdP logout remains its own concern.

`npm test` covers both sign-in/sign-out journeys, token revocation, one-time IdP signoff redirect state, operation routing, browser-session shape, broker throttling, WebMCP registration lifecycle, and audit pagination, including assertions that PKCE verifiers and PingOne access, ID, and refresh tokens never appear in broker API responses.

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

1. **Interactive browser Worker application** — PingOne Worker application `9691a97b-0a88-49d5-b566-44ca4750b244` configured for Authorization Code + PKCE, with `https://cprice-ping.github.io/WebMCP-Console/` (and the local dev redirect URI) registered. Set `BROWSER_CLIENT_ID` and `BROWSER_REDIRECT_URI` on the broker; the PKCE exchange uses the Client ID and no client secret.
2. **CIBA Worker application** ("WebMCP-Console - CIBA") — confidential Worker application (`CLIENT_SECRET_BASIC`) with the **CIBA grant** enabled; no redirect URIs. Its client secret goes in `server/.env` or the `consoleapi-secrets` k8s secret.

**Both Client IDs must belong to PingOne Worker applications.** This environment injects/administers the delegated Admin Roles through the Worker application model, and the PingOne Admin API stack authorizes requests through those role bindings. Using a public SPA application instead results in successful sign-in but missing administrative access/environments.
3. **DaVinci flow** ("WebMCP-Console -- CIBA (Login)") — a CIBA-flow (Settings → CIBA Flow toggle) ending in **Return CIBA Success / Return CIBA Error** connectors: `findUser(loginHint)` → OOB start → email magic link → OOB continue → Recognize `authenticateUser` push → success/error.
4. **DaVinci app + flow policy** ("WebMCP Console" / "WebMCP - CIBA (Login)", trigger AUTHENTICATION + CIBA) — assigned to the CIBA OIDC client's flow policy.
5. **openid resource grant** — the CIBA client is granted `openid`, `profile`, `email` scopes.

The signed-in user needs the appropriate **PingOne delegated-admin role assignments** on the organization/environment they will manage. The Admin resource server authorizes requests by resolving the admin-role bindings and organization/environment scope configured for the token's `sub`, not by reading scopes from the token or application configuration. Start with a delegated admin rather than a normal end-user account. A user with insufficient roles can still sign in, but affected API calls return `403` errors in the console.

One remaining manual step: the PingOne Notifications DaVinci connector instance ("PingOne Notifications") needs a real **worker application client ID/secret** with the "Email Notification Sender" permission so the flow can email the magic link — configure it in the DaVinci connector UI.

## Backend architecture

The Console UI remains static and runs from Pages. The separately hosted broker (`server/`) owns both authentication journeys, server-side PingOne credentials, and the fixed operation endpoints used by console tools.

Broker endpoints:

- `POST /api/auth/oidc/start` — creates server-side interactive PKCE state/verifier/nonce and returns the PingOne authorization URL for the Worker browser client.
- `POST /api/auth/oidc/complete` — consumes a one-time code/state pair, performs the PKCE exchange with the Client ID (no client secret), validates nonce/audience, and returns only an opaque broker session.
- `POST /api/auth/start` — starts a CIBA backchannel authorization; returns only a random `request_id` and the tab-facing poll cadence (`retry_after`).
- `GET /api/auth/status?request_id=…` — proxy-polls PingOne's CIBA token endpoint honoring the AS's `interval` and `slow_down`; reports `pending` / `approved` / `denied` / `expired` / `error` (and `consumed` after pickup; unknown request IDs return `404`).
- `POST /api/auth/token` — one-time session establishment; consumes the approved ceremony and returns an opaque `session_token` plus display-safe profile claims, never PingOne tokens.
- `POST /api/auth/logout` — destroys the server-side broker session, requests PingOne token revocation, and returns token-revocation results. Interactive sessions receive a one-time `end_session_path`/`logout_state` for OIDC RP-Initiated Logout; CIBA sessions remain non-navigational. An invalid handle still succeeds.
- `GET /api/auth/logoff/redirect?state=…` — consumes that one-time state and `302`-redirects the browser to `/as/signoff` with the server-held ID-token hint and registered post-logout redirect URI.
- `POST /api/operations/:operation` — authenticated with the broker session credential; accepts only the closed, validated operation vocabulary in `server/lib/pingone-operations.js`.
- `GET /health` — liveness/readiness check.

Broker sessions live in an in-memory map (`server/session-store.js`) and expire with the PingOne access token response's `expires_in` (no refresh); pending CIBA ceremonies are retained for five minutes after expiry. Run one replica, or replace the store with shared durable session storage before scaling horizontally.

Because `/api/auth/start` is unauthenticated, it is throttled per client IP and per target email (`CIBA_START_WINDOW_MS` default 10 minutes, `CIBA_START_MAX_PER_IP` default 5, `CIBA_START_MAX_PER_EMAIL` default 3) and caps concurrent pending/approved ceremonies (`CIBA_MAX_PENDING` default 100), returning `429` with `Retry-After`. When running behind a reverse proxy, set `TRUST_PROXY` so the per-IP limit sees client addresses rather than the proxy's; k8s deployment sets it to `1` for the ingress hop.
