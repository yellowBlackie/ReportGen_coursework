export const API = import.meta.env.VITE_API_URL || 'http://localhost:4000/api';

// На цих маршрутах 401 означає неправильні облікові дані, а не завершення сесії.
const PUBLIC_AUTH = new Set([
  '/auth/login',
  '/auth/register',
  '/auth/verify-email',
  '/auth/resend-verification',
]);
export const SESSION_EXPIRED_MESSAGE = 'Сеанс завершився. Увійдіть повторно.';

// Кожен вхід і вихід змінює epoch: 401 від запиту попередньої сесії або від паралельних запитів
// після першого 401 сесію вдруге не завершує.
const session = { epoch: 0, active: false, onExpired: null };
export function beginSession() {
  session.epoch++;
  session.active = true;
}
export function endSession() {
  session.epoch++;
  session.active = false;
}
// Номер запам'ятовується до запиту; після відповіді isCurrentSession показує, чи це досі та сама
// активна сесія, — інакше результат належить попередньому користувачеві й стан не змінюється.
export const sessionEpoch = () => session.epoch;
export const isCurrentSession = epoch => session.active && session.epoch === epoch;
// Обробник викликається один раз на сесію, коли захищений запит поточної сесії отримав 401.
export function onSessionExpired(fn) {
  session.onExpired = fn;
  return () => {
    if (session.onExpired === fn) session.onExpired = null;
  };
}

export async function api(path, { method = 'GET', body, signal } = {}) {
  const epoch = session.epoch;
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
    const expired = res.status === 401 && !PUBLIC_AUTH.has(path);
    const err = new Error(expired ? SESSION_EXPIRED_MESSAGE : detail?.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.retryAfter = res.headers.get('Retry-After');
    if (detail?.field) err.field = detail.field;
    if (detail?.code) err.code = detail.code;
    if (expired) {
      err.sessionExpired = true;
      if (session.active && session.epoch === epoch) {
        endSession();
        session.onExpired?.();
      }
    }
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
