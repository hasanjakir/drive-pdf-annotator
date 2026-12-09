// Google OAuth 2.0 implicit (redirect) flow.
// Redirect instead of popup so it also works when the app is installed
// to the iPad Home Screen, where popups are unreliable.

const CLIENT_ID = import.meta.env.VITE_GOOGLE_CLIENT_ID as string | undefined;
const SCOPE = 'https://www.googleapis.com/auth/drive';
const TOKEN_KEY = 'gdrive.token';
const HINT_KEY = 'gdrive.hint';

interface StoredToken {
  accessToken: string;
  expiresAt: number;
}

export function clientIdConfigured(): boolean {
  return !!CLIENT_ID;
}

function redirectUri(): string {
  return window.location.origin + window.location.pathname;
}

/** Call once at startup: picks up a token returned in the URL hash. */
export function consumeRedirect(): string | null {
  const hash = window.location.hash.startsWith('#') ? window.location.hash.slice(1) : '';
  if (!hash) return null;
  const params = new URLSearchParams(hash);
  const error = params.get('error');
  const token = params.get('access_token');
  if (!token && !error) return null;
  history.replaceState(null, '', redirectUri() + window.location.search);
  if (error) {
    // Silent sign-in failed; the next signIn() will show the consent screen.
    localStorage.removeItem(HINT_KEY);
    return error;
  }
  const expiresIn = Number(params.get('expires_in') ?? '3600');
  const stored: StoredToken = { accessToken: token!, expiresAt: Date.now() + (expiresIn - 60) * 1000 };
  localStorage.setItem(TOKEN_KEY, JSON.stringify(stored));
  localStorage.setItem(HINT_KEY, '1');
  return null;
}

export function getToken(): string | null {
  const raw = localStorage.getItem(TOKEN_KEY);
  if (!raw) return null;
  try {
    const t = JSON.parse(raw) as StoredToken;
    if (Date.now() < t.expiresAt) return t.accessToken;
  } catch {
    /* ignore */
  }
  return null;
}

/** True if the user signed in before, so a silent re-auth is likely to work. */
export function hasSignedInBefore(): boolean {
  return localStorage.getItem(HINT_KEY) === '1';
}

export function signIn(silent = hasSignedInBefore()): void {
  if (!CLIENT_ID) throw new Error('VITE_GOOGLE_CLIENT_ID is not set');
  const params = new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: redirectUri(),
    response_type: 'token',
    scope: SCOPE,
    include_granted_scopes: 'true',
  });
  if (silent) params.set('prompt', 'none');
  window.location.assign('https://accounts.google.com/o/oauth2/v2/auth?' + params.toString());
}

export function signOut(): void {
  const t = getToken();
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(HINT_KEY);
  localStorage.removeItem('userName');
  if (t) {
    fetch('https://oauth2.googleapis.com/revoke?token=' + encodeURIComponent(t), { method: 'POST' }).catch(() => {});
  }
}
