// Розклад задається в київському часі, моменти запуску зберігаються в UTC. Неіснуючий час весняного
// переходу зсувається на годину вперед, а з двох однакових моментів восени береться перший.
export const ZONE = 'Europe/Kyiv';
const MINUTE = 60000,
  DAY = 86400000;
const fmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

export function kyivParts(at) {
  const p = Object.fromEntries(fmt.formatToParts(new Date(at)).map(x => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour, mi: +p.minute };
}
const pad = n => String(n).padStart(2, '0');
export const isoDate = ({ y, m, d }) => `${y}-${pad(m)}-${pad(d)}`;
function offsetAt(ts) {
  const p = kyivParts(ts);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi) - Math.floor(ts / MINUTE) * MINUTE;
}
export function kyivToUtc(y, m, d, h, mi) {
  const local = Date.UTC(y, m - 1, d, h, mi);
  const offsets = [...new Set([offsetAt(local - 12 * 3600000), offsetAt(local + 12 * 3600000)])];
  const valid = offsets
    .map(o => local - o)
    .filter(t => {
      const p = kyivParts(t);
      return p.y === y && p.m === m && p.d === d && p.h === h && p.mi === mi;
    });
  if (valid.length) return new Date(Math.min(...valid));
  return new Date(local - offsetAt(local - 12 * 3600000));
}
const toDay = ({ y, m, d }) => Date.UTC(y, m - 1, d);
const fromDay = ms => {
  const t = new Date(ms);
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
};
export const addDays = (date, n) => fromDay(toDay(date) + n * DAY);
export const daysInMonth = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
export const isoWeekday = date => {
  const w = new Date(toDay(date)).getUTCDay();
  return w === 0 ? 7 : w;
};

// Старі щотижневі підписки без дня тижня — понеділок. Якщо в місяці немає обраного числа,
// запуск в останній день місяця.
export function runsOn(schedule, date) {
  if (schedule.frequency === 'daily') return true;
  if (schedule.frequency === 'weekly') return isoWeekday(date) === (schedule.day_of_week || 1);
  if (schedule.frequency === 'monthly')
    return date.d === Math.min(schedule.day_of_month || 1, daysInMonth(date.y, date.m));
  return false;
}
const sendTime = schedule => {
  const [h, mi] = String(schedule.send_at || '09:00')
    .trim()
    .split(':')
    .map(Number);
  return { h, mi };
};
const runAt = (schedule, date) => {
  const { h, mi } = sendTime(schedule);
  return kyivToUtc(date.y, date.m, date.d, h, mi);
};

export function nextOccurrence(schedule, from) {
  const floor = Math.floor(new Date(from).getTime() / MINUTE) * MINUTE;
  let date = kyivParts(floor);
  date = { y: date.y, m: date.m, d: date.d };
  for (let i = 0; i < 400; i++, date = addDays(date, 1)) {
    if (!runsOn(schedule, date)) continue;
    const t = runAt(schedule, date);
    if (t.getTime() >= floor) return t;
  }
  return null;
}
// Формат збігається з last_run_key старого планувальника, тому виконаний запуск розпізнається після міграції 005.
export const kyivLabel = at => {
  const p = kyivParts(at);
  return `${isoDate(p)} ${pad(p.h)}:${pad(p.mi)}`;
};
export const slotKey = at => kyivLabel(at).replace(' ', 'T');
// Пропускаємо вже виконаний слот, щоб не продублювати лист, якщо підписку змінили в ту саму хвилину.
export function initialRun(schedule, at) {
  let t = nextOccurrence(schedule, at);
  if (t && schedule.last_run_key && slotKey(t) === String(schedule.last_run_key).trim())
    t = nextOccurrence(schedule, t.getTime() + MINUTE);
  return t;
}
export function latestOccurrence(schedule, at) {
  const ts = new Date(at).getTime();
  let date = kyivParts(ts);
  date = { y: date.y, m: date.m, d: date.d };
  for (let i = 0; i < 400; i++, date = addDays(date, -1)) {
    if (!runsOn(schedule, date)) continue;
    const t = runAt(schedule, date);
    if (t.getTime() <= ts) return t;
  }
  return null;
}

// Період рахується від запланованого часу, а не від фактичного надсилання. Тиждень — понеділок–неділя.
export const REPORT_PERIODS = ['fixed', 'previous_day', 'previous_week', 'previous_month'];
export function reportPeriod(mode, slot) {
  const p = kyivParts(slot),
    today = { y: p.y, m: p.m, d: p.d };
  if (mode === 'previous_day') {
    const d = addDays(today, -1);
    return { date_from: isoDate(d), date_to: isoDate(d) };
  }
  if (mode === 'previous_week') {
    const monday = addDays(today, -(isoWeekday(today) - 1));
    return { date_from: isoDate(addDays(monday, -7)), date_to: isoDate(addDays(monday, -1)) };
  }
  if (mode === 'previous_month') {
    const y = today.m === 1 ? today.y - 1 : today.y,
      m = today.m === 1 ? 12 : today.m - 1;
    return { date_from: isoDate({ y, m, d: 1 }), date_to: isoDate({ y, m, d: daysInMonth(y, m) }) };
  }
  return null;
}

// 4xx і мережеві помилки повторюємо; 5xx, помилки автентифікації й адреси — ні.
const TEMPORARY_CODES = new Set([
  'ECONNECTION',
  'ETIMEDOUT',
  'ESOCKET',
  'EDNS',
  'ECONNRESET',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);
export function isTemporarySmtpError(err) {
  const code = Number(err?.responseCode);
  if (code >= 400 && code < 500) return true;
  if (code >= 500) return false;
  return TEMPORARY_CODES.has(err?.code);
}
// Разом із першою спробою — не більше трьох.
export const RETRY_DELAYS_MIN = [15, 60];
// Пропущений через простій лист надсилаємо лише протягом 24 годин.
export const CATCH_UP_MS = 24 * 3600000;
