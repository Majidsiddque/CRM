// In-memory browser authentication client for CRM.
//
// Security guarantees:
//   - Access JWT, user profile, and temporary single-use login challenge state
//     are stored ONLY in closure memory (never localStorage or sessionStorage).
//   - Passwords are NEVER retained in closure memory after POST /api/auth/login.
//   - Refresh token is managed strictly by the browser as an HttpOnly cookie
//     (never read, written, or exposed to JavaScript).
//   - Never sends client-selected X-Institute-Id headers; institute identity is
//     derived server-side from the authenticated session & DB membership.
//   - Multi-institute selection submits ONLY the server-issued single-use
//     challenge and a verified instituteId to POST /api/auth/select-institute,
//     and clears temporary challenge state on success, failure, expiry,
//     cancellation, or logout.
//   - Deduplicates concurrent refresh attempts so parallel 401 responses do not
//     trigger false refresh-token replay revocations.

export function createCrmAuthClient(options = {}) {
  const fetchImpl = options.fetchImpl ?? ((...args) => globalThis.fetch(...args));
  const onAuthChange = options.onAuthChange ?? (() => undefined);
  const onSessionExpired = options.onSessionExpired ?? (() => undefined);

  let accessToken = null;
  let currentUser = null;
  let inflightRefresh = null;
  let pendingSelection = null; // { challenge, expiresAt, memberships } — never stores password

  function clearMemory() {
    accessToken = null;
    currentUser = null;
    pendingSelection = null;
  }

  function getUser() {
    return currentUser ? { ...currentUser } : null;
  }

  function isAuthenticated() {
    return Boolean(accessToken && currentUser);
  }

  function getPendingMemberships() {
    if (!pendingSelection) return [];
    if (Date.now() >= pendingSelection.expiresAt) {
      pendingSelection = null;
      return [];
    }
    return pendingSelection.memberships.map((m) => ({ ...m }));
  }

  function cancelInstituteSelection() {
    pendingSelection = null;
  }

  async function login(email, password, instituteId) {
    const payload = { email, password };
    if (typeof instituteId === 'string' && instituteId.trim() !== '') {
      payload.instituteId = instituteId.trim();
    }

    const res = await fetchImpl('/api/auth/login', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    const data = await res.json().catch(() => ({ error: 'Invalid email or password' }));
    if (!res.ok) {
      pendingSelection = null;
      throw new Error(data.error || 'Invalid email or password');
    }

    // Multi-institute account: server verified password and issued a single-use
    // 5-minute login challenge without creating a session. Never retain password.
    if (
      data.requiresInstituteSelection === true &&
      typeof data.challenge === 'string' &&
      data.challenge.trim() !== '' &&
      Array.isArray(data.memberships)
    ) {
      const normalizedMemberships = data.memberships
        .filter((m) => m && typeof m.instituteId === 'string' && typeof m.role === 'string')
        .map((m) => ({
          instituteId: m.instituteId,
          instituteName: typeof m.instituteName === 'string' ? m.instituteName : null,
          role: m.role,
        }));

      if (normalizedMemberships.length === 0) {
        pendingSelection = null;
        throw new Error('No active institute memberships available');
      }

      const ttlSeconds =
        typeof data.expiresIn === 'number' && data.expiresIn > 0 ? data.expiresIn : 300;
      pendingSelection = {
        challenge: data.challenge.trim(),
        expiresAt: Date.now() + ttlSeconds * 1000,
        memberships: normalizedMemberships,
      };
      return {
        requiresInstituteSelection: true,
        expiresIn: ttlSeconds,
        memberships: getPendingMemberships(),
      };
    }

    if (!data.accessToken || !data.user) {
      pendingSelection = null;
      throw new Error(data.error || 'Invalid email or password');
    }

    pendingSelection = null;
    accessToken = String(data.accessToken);
    currentUser = { ...data.user };
    onAuthChange(getUser());
    return {
      ...getUser(),
      requiresInstituteSelection: false,
    };
  }

  async function selectInstitute(instituteId) {
    if (!pendingSelection) {
      throw new Error('Please sign in again to select an institute');
    }

    if (Date.now() >= pendingSelection.expiresAt) {
      pendingSelection = null;
      throw new Error('Login challenge expired; please sign in again');
    }

    const allowed = pendingSelection.memberships.some((m) => m.instituteId === instituteId);
    if (!allowed) {
      throw new Error('Selected institute is not available for this account');
    }

    const { challenge } = pendingSelection;
    let res;
    try {
      res = await fetchImpl('/api/auth/select-institute', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ challenge, instituteId }),
      });
    } catch {
      pendingSelection = null;
      throw new Error('Unable to complete institute selection; please sign in again');
    }

    const data = await res.json().catch(() => ({ error: 'Unable to sign in to the selected institute' }));
    if (!res.ok || !data.accessToken || !data.user) {
      pendingSelection = null;
      throw new Error(data.error || 'Unable to sign in to the selected institute');
    }

    pendingSelection = null;
    accessToken = String(data.accessToken);
    currentUser = { ...data.user };
    onAuthChange(getUser());
    return {
      ...getUser(),
      requiresInstituteSelection: false,
    };
  }

  async function refresh() {
    if (inflightRefresh) {
      return inflightRefresh;
    }

    inflightRefresh = (async () => {
      try {
        const res = await fetchImpl('/api/auth/refresh', {
          method: 'POST',
          credentials: 'include',
        });

        if (!res.ok) {
          clearMemory();
          onAuthChange(null);
          onSessionExpired();
          return false;
        }

        const data = await res.json().catch(() => null);
        if (!data || !data.accessToken || !data.user) {
          clearMemory();
          onAuthChange(null);
          onSessionExpired();
          return false;
        }

        pendingSelection = null;
        accessToken = String(data.accessToken);
        currentUser = { ...data.user };
        onAuthChange(getUser());
        return true;
      } catch {
        clearMemory();
        onAuthChange(null);
        onSessionExpired();
        return false;
      } finally {
        inflightRefresh = null;
      }
    })();

    return inflightRefresh;
  }

  async function logout() {
    const tokenForLogout = accessToken;
    clearMemory();
    try {
      const headers = {};
      if (tokenForLogout) {
        headers.Authorization = `Bearer ${tokenForLogout}`;
      }
      await fetchImpl('/api/auth/logout', {
        method: 'POST',
        credentials: 'include',
        headers,
      });
    } finally {
      onAuthChange(null);
    }
  }

  async function authFetch(url, fetchOptions = {}) {
    if (!accessToken) {
      const ok = await refresh();
      if (!ok) {
        throw new Error('Authentication required');
      }
    }

    const buildHeaders = () => {
      const merged = {
        'Content-Type': 'application/json',
        ...(fetchOptions.headers ?? {}),
        Authorization: `Bearer ${accessToken}`,
      };
      // Strip any accidental client-supplied institute override header.
      delete merged['X-Institute-Id'];
      delete merged['x-institute-id'];
      return merged;
    };

    let response = await fetchImpl(url, {
      ...fetchOptions,
      credentials: 'same-origin',
      headers: buildHeaders(),
    });

    if (response.status === 401) {
      const refreshed = await refresh();
      if (!refreshed) {
        throw new Error('Session expired. Please sign in again.');
      }
      response = await fetchImpl(url, {
        ...fetchOptions,
        credentials: 'same-origin',
        headers: buildHeaders(),
      });
    }

    return response;
  }

  return {
    login,
    selectInstitute,
    cancelInstituteSelection,
    getPendingMemberships,
    refresh,
    logout,
    authFetch,
    getUser,
    isAuthenticated,
  };
}
