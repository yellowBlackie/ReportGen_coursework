export const API = import.meta.env.VITE_API_URL || 'http://localhost:4000/api';

export async function api(path, { method = 'GET', body, signal } = {}) {
  const res = await fetch(API + path, {
    method,
    signal,
    credentials: 'include',
    headers: body && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? (body instanceof FormData ? body : JSON.stringify(body)) : undefined,
  });
  if (!res.ok) {
    let detail;
    try {
      detail = await res.json();
    } catch {}
    const err = new Error(detail?.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.retryAfter = res.headers.get('Retry-After');
    if (detail?.field) err.field = detail.field;
    if (detail?.code) err.code = detail.code;
    throw err;
  }
  return res.headers.get('content-type')?.includes('application/pdf') ? res.blob() : res.json();
}

export const shortDate = s =>
  s
    ? new Intl.DateTimeFormat('uk-UA', { day: '2-digit', month: 'short', year: 'numeric' }).format(
        new Date(s),
      )
    : '—';
