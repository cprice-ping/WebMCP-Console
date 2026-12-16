// Browser-side persistence for the opaque broker session. PingOne tokens never
// live here: the broker owns them and the tab holds only a capability-limited
// broker credential plus display-safe profile claims.

const SESSION_KEY = "p1.oidc.session";

function storageGet(key, fallback) {
  const value = localStorage.getItem(key);
  if (!value) {
    return fallback;
  }
  try {
    return JSON.parse(value);
  } catch (_error) {
    return fallback;
  }
}

export function loadSession() {
  return storageGet(SESSION_KEY, null);
}

export function saveSession(session) {
  localStorage.setItem(SESSION_KEY, JSON.stringify(session));
}

export function clearSession() {
  localStorage.removeItem(SESSION_KEY);
}

export function getPreferredUsername(session) {
  if (!session?.userInfo) {
    return "";
  }

  const userInfoName =
    session.userInfo.preferred_username ||
    session.userInfo.username ||
    session.userInfo.name ||
    [session.userInfo.given_name, session.userInfo.family_name].filter(Boolean).join(" ") ||
    session.userInfo.email;
  return userInfoName ? String(userInfoName) : "";
}
