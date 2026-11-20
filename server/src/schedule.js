// Календарні розрахунки розсилок у часовому поясі Europe/Kyiv, без сторонніх бібліотек.
// Розклад задається у місцевому київському часі (send_at «ГГ:ХХ»), моменти запуску зберігаються в UTC.
// Переходи між літнім і зимовим часом:
//  - неіснуючий місцевий час (весняний перехід, напр. 03:30) зсувається вперед на годину (04:30);
//  - неоднозначний час (осінній перехід, 03:30 двічі) — береться перше настання, лист надсилається один раз.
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

// Місцеві дата й час у Києві для моменту (Date або мс).
export function kyivParts(at) {
  const p = Object.fromEntries(fmt.formatToParts(new Date(at)).map(x => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour, mi: +p.minute };
}
const pad = n => String(n).padStart(2, '0');
export const isoDate = ({ y, m, d }) => `${y}-${pad(m)}-${pad(d)}`;
// Зміщення Києва від UTC (мс) у момент ts.
function offsetAt(ts) {
  const p = kyivParts(ts);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi) - Math.floor(ts / MINUTE) * MINUTE;
}
// Місцевий київський час → момент UTC (з правилами для переходів часу, див. вище).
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
  return new Date(local - offsetAt(local - 12 * 3600000)); // неіснуючий час: зміщення до переходу → на годину пізніше
}
// Операції з календарними датами (без часу): дата як {y,m,d}.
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

// Чи припадає запуск на цю дату. Щотижневі без дня тижня (старі підписки) — понеділок.
// Щомісячні: якщо в місяці немає обраного числа (29–31), запуск в останній день місяця.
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

// Найближчий запуск не раніше за from (з точністю до хвилини).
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
// Ключ запланованого запуску (місцевий київський час «РРРР-ММ-ДДTГГ:ХХ»). Збігається з форматом
// last_run_key попередньої версії планувальника, тому вже виконаний запуск розпізнається після міграції 005.
export const kyivLabel = at => {
  const p = kyivParts(at);
  return `${isoDate(p)} ${pad(p.h)}:${pad(p.mi)}`;
};
export const slotKey = at => kyivLabel(at).replace(' ', 'T');
// Перший запуск нової, зміненої, відновленої або перенесеної зі старої схеми підписки: найближчий
// не раніше за поточну хвилину, крім запуску, який уже виконано (last_run_key) — щоб лист не продублювався,
// якщо підписку змінили або відновили в ту саму хвилину, коли її щойно надіслано.
export function initialRun(schedule, at) {
  let t = nextOccurrence(schedule, at);
  if (t && schedule.last_run_key && slotKey(t) === String(schedule.last_run_key).trim())
    t = nextOccurrence(schedule, t.getTime() + MINUTE);
  return t;
}
// Останній запуск, що вже настав (не пізніше at).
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

// Звітний період для запуску slot (обчислюється від ЗАПЛАНОВАНОГО часу, а не від фактичного надсилання).
// Попередній тиждень — календарний тиждень понеділок–неділя, що передує тижню запуску.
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

// Тимчасові збої SMTP (повторюються): відповіді 4xx та мережеві помилки. Постійні (5xx, автентифікація,
// некоректна адреса) не повторюються.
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
// Повтори після тимчасового збою: через 15 і 60 хвилин (усього не більше 3 спроб).
export const RETRY_DELAYS_MIN = [15, 60];
// Догінний лист після простою — лише якщо із запланованого часу минуло не більше 24 годин.
export const CATCH_UP_MS = 24 * 3600000;
