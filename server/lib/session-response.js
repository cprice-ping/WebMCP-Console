import { createBrokerSession } from "../session-store.js";

// The token arrived directly from PingOne over TLS. Its JWT is retained only
// in the server-side token set; these safe display claims suffice in the UI.
function profileFromIdToken(idToken) {
  try {
    const claims = JSON.parse(Buffer.from(idToken.split(".")[1], "base64url").toString("utf8"));
    if (!claims?.sub) return null;
    return {
      sub: claims.sub,
      preferred_username: claims.preferred_username || claims.email || "",
      username: claims.preferred_username || claims.email || "",
      email: claims.email || "",
      name: claims.name || "",
      given_name: claims.given_name || "",
      family_name: claims.family_name || ""
    };
  } catch {
    return null;
  }
}

// The ONLY way an authentication journey establishes a browser session. No
// path may serialize the PingOne access/id/refresh tokens to the browser.
// `channel` records auth journey provenance; it is not an actor-type claim.
export function sessionResponse(tokenResponse, { envId, clientId, channel }) {
  const profile = profileFromIdToken(tokenResponse.id_token);
  const session = createBrokerSession({
    tokenResponse,
    envId,
    clientId,
    channel,
    profile
  });
  return {
    session_token: session.sessionToken,
    expires_at: new Date(session.expiresAt).toISOString(),
    env_id: envId,
    client_id: clientId,
    scope: tokenResponse.scope || "openid profile email",
    auth_mode: channel,
    profile
  };
}
