// Thin JSON client over the auth client's authFetch (Bearer token in memory,
// silent refresh through the HttpOnly cookie). Errors carry the server's message.

let fetcher = null;

export function setFetcher(fn) {
  fetcher = fn;
}

async function request(method, url, body) {
  if (!fetcher) throw new Error('Not signed in');
  const init = { method };
  if (body !== undefined) {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  const res = await fetcher(url, init);
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(typeof data.error === 'string' ? data.error : `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

export const api = {
  get: (url) => request('GET', url),
  post: (url, body = {}) => request('POST', url, body),
  patch: (url, body = {}) => request('PATCH', url, body),
  put: (url, body = {}) => request('PUT', url, body),
  del: (url) => request('DELETE', url),
};

/** Builds "?a=1&b=2", skipping empty values. */
export function qs(params) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) {
    if (v !== undefined && v !== null && v !== '' && v !== false) p.set(k, String(v));
  }
  const s = p.toString();
  return s ? `?${s}` : '';
}

/** Cached small lists (courses, batches) shared by forms; invalidated after edits. */
const cache = new Map();
export async function cached(url) {
  if (!cache.has(url)) cache.set(url, api.get(url).catch((e) => { cache.delete(url); throw e; }));
  return cache.get(url);
}
export function invalidate(prefix) {
  for (const key of [...cache.keys()]) if (!prefix || key.startsWith(prefix)) cache.delete(key);
}
