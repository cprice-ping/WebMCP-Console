import { randomUUID } from "crypto";

// Opaque broker session → server-side PingOne token response.
// Single-instance in-memory storage, matching the broker's existing demo
// posture. Nothing in this map is ever serialized to the browser.
const sessions = new Map();

export function createBrokerSession({ tokenResponse, envId, clientId, channel = "unknown", profile = null }) {
  const sessionToken = `${randomUUID()}${randomUUID()}`;
  const expiresIn = Math.max(Number(tokenResponse.expires_in) || 3600, 1);
  const session = {
    tokenResponse,
    envId,
    clientId,
    channel,
    profile,
    expiresAt: Date.now() + expiresIn * 1000
  };
  sessions.set(sessionToken, session);
  return { sessionToken, expiresAt: session.expiresAt };
}

export function getBrokerSession(sessionToken) {
  if (!sessionToken) return null;
  const session = sessions.get(sessionToken);
  if (!session) return null;
  if (Date.now() >= session.expiresAt) {
    sessions.delete(sessionToken);
    return null;
  }
  return session;
}

export function destroyBrokerSession(sessionToken) {
  return sessions.delete(sessionToken);
}
