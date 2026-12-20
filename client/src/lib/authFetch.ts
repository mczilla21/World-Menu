// Staff login token plumbing.
//
// When a staff member signs in with their PIN the server hands back a token (see
// server/src/auth.ts). The server refuses staff-only requests without it, so every
// request this app makes to its own /api/ gets the token attached here, in one place,
// instead of in each of the ~150 fetch() calls around the app.

const TOKEN_KEY = 'wm_token';
const STAFF_PAGES = ['/server', '/kitchen', '/admin', '/staff-select'];

export function getToken(): string {
  try { return sessionStorage.getItem(TOKEN_KEY) || ''; } catch { return ''; }
}

export function setToken(token: string) {
  try { sessionStorage.setItem(TOKEN_KEY, token); } catch {}
}

export function clearStaffSession() {
  try {
    for (const k of [TOKEN_KEY, 'wm_employee', 'wm_station', 'wm_pin', 'wm_access', 'wm_clocked_in']) sessionStorage.removeItem(k);
    localStorage.removeItem('role');
  } catch {}
}

/** For the few things the browser opens by itself (popups, download links). */
export function withToken(url: string): string {
  const t = getToken();
  if (!t) return url;
  return url + (url.includes('?') ? '&' : '?') + 'wm_token=' + encodeURIComponent(t);
}

let bouncing = false;

export function installAuthFetch() {
  const realFetch = window.fetch.bind(window);

  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url;
    const isOurApi = url.startsWith('/api/') || url.startsWith(window.location.origin + '/api/');
    if (!isOurApi) return realFetch(input, init);

    const token = getToken();
    if (token) {
      const headers = new Headers(init?.headers || (typeof input === 'object' && !(input instanceof URL) ? input.headers : undefined));
      headers.set('x-wm-token', token);
      init = { ...init, headers };
    }

    const res = await realFetch(input, init);

    // Login no longer valid (PIN changed, staff member removed, or this screen was left
    // open across an update that introduced logins) -- send a staff screen back to the
    // PIN pad rather than leaving it sitting there silently failing. Guest pages stay put.
    if (res.status === 401 && !bouncing && STAFF_PAGES.some(p => window.location.pathname.startsWith(p))) {
      let authRequired = false;
      try { authRequired = (await res.clone().json())?.error === 'auth_required'; } catch {}
      if (authRequired) {
        bouncing = true;
        clearStaffSession();
        window.location.href = '/';
      }
    }
    return res;
  };
}
