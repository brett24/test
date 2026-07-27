// Shared helpers for the phone.com pipeline scripts.

export const API_BASE = 'https://api.phone.com/v4';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function requireEnv(name) {
  const v = process.env[name];
  if (!v) {
    console.error(`Missing required env var: ${name}`);
    process.exit(1);
  }
  return v;
}

/** First present value among dotted key paths. */
export function pick(obj, keys) {
  for (const k of keys) {
    const v = k.split('.').reduce((o, p) => (o == null ? undefined : o[p]), obj);
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return undefined;
}

let accessToken = process.env.PHONECOM_ACCESS_TOKEN || null;

export async function getAccessToken() {
  if (accessToken) return accessToken;
  const clientId = requireEnv('PHONECOM_CLIENT_ID');
  const clientSecret = requireEnv('PHONECOM_CLIENT_SECRET');
  const res = await fetch(`${API_BASE}/oauth/access-token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: clientId,
      client_secret: clientSecret,
    }),
  });
  if (!res.ok) {
    throw new Error(`phone.com auth failed: ${res.status} ${await res.text()}`);
  }
  const body = await res.json();
  accessToken = body.access_token;
  if (!accessToken) throw new Error('phone.com auth response had no access_token');
  return accessToken;
}

/**
 * fetch with retry/backoff for 429 and 5xx. Backoff: 2s, 4s, 8s, 16s
 * (honors Retry-After on 429 when present). 4xx other than 429 do not retry.
 */
export async function fetchWithRetry(url, options = {}, attempts = 5) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      const token = await getAccessToken();
      const res = await fetch(url, {
        ...options,
        headers: { ...options.headers, authorization: `Bearer ${token}` },
      });
      if (res.ok) return res;
      if (res.status === 401 && i === 0) {
        accessToken = null; // token expired mid-run; re-auth once
        continue;
      }
      if (res.status !== 429 && res.status < 500) return res; // caller handles hard 4xx
      const retryAfter = Number(res.headers.get('retry-after')) * 1000;
      lastErr = new Error(`HTTP ${res.status} from ${url}`);
      await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 2000 * 2 ** i);
    } catch (err) {
      lastErr = err;
      await sleep(2000 * 2 ** i);
    }
  }
  throw lastErr;
}
