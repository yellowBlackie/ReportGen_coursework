// Підписки на розсилку: перевірка розкладу, параметрів і звітного періоду.
// Розширений розклад потребує міграції 005; без неї діє спрощений розклад (щодня або щопонеділка).
import { query } from './db.js';
import { ValidationError, HttpError } from './errors.js';
import { REPORT_PERIODS, reportPeriod, initialRun } from './schedule.js';
import { resolveParameters, templateFields } from './parameters.js';

let cache = { value: null, at: 0 };
export async function scheduleSupported() {
  if (cache.value !== null && Date.now() - cache.at < 30000) return cache.value;
  const r = await query(
    "SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='subscriptions' AND column_name='next_run_at'",
  );
  cache = { value: r.rowCount > 0, at: Date.now() };
  return cache.value;
}
export function resetScheduleCache() {
  cache = { value: null, at: 0 };
}
const MIGRATION_MESSAGE =
  'Розширений розклад розсилки недоступний: застосуйте міграцію БД (npm run db:migrate)';

// Ліміт підписок на одного користувача (разом із призупиненими).
export const MAX_SUBSCRIPTIONS = 20;
export const FREQUENCIES = ['daily', 'weekly', 'monthly'];
const isInt = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
// Розклад із тіла запиту поверх поточного (для редагування). Повертає повний перевірений розклад.
export function parseSchedule(body, current = {}, { supported = true } = {}) {
  const pick = k => (body[k] !== undefined ? body[k] : current[k]);
  const frequency = pick('frequency') ?? 'weekly';
  if (!FREQUENCIES.includes(frequency))
    throw new ValidationError('Оберіть періодичність: щодня, щотижня або щомісяця', 'frequency');
  const send_at = pick('send_at') ?? '09:00';
  if (typeof send_at !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(send_at.trim()))
    throw new ValidationError('Вкажіть час у форматі ГГ:ХХ', 'send_at');
  let day_of_week = null,
    day_of_month = null;
  if (frequency === 'weekly') {
    day_of_week = pick('day_of_week') ?? 1;
    if (!isInt(day_of_week, 1, 7)) throw new ValidationError('Оберіть день тижня', 'day_of_week');
  }
  if (frequency === 'monthly') {
    day_of_month = pick('day_of_month') ?? 1;
    if (!isInt(day_of_month, 1, 31))
      throw new ValidationError('Оберіть число місяця від 1 до 31', 'day_of_month');
  }
  const report_period = pick('report_period') ?? 'fixed';
  if (!REPORT_PERIODS.includes(report_period))
    throw new ValidationError('Оберіть звітний період', 'report_period');
  if (
    !supported &&
    (frequency === 'monthly' || (day_of_week !== null && day_of_week !== 1) || report_period !== 'fixed')
  )
    throw new HttpError(503, MIGRATION_MESSAGE);
  return { frequency, send_at: send_at.trim(), day_of_week, day_of_month, report_period };
}

// Динамічний період можливий лише тоді, коли в шаблоні є обидва фільтри дат і вони не приховані:
// інакше звіт сформувався б без обмеження за датами. Повертає текст проблеми або null.
export function periodProblem(template) {
  const fields = templateFields(template).fields;
  const usable = key =>
    fields.some(f => f.key === key && f.kind === 'filter' && f.type === 'date' && !f.hidden);
  if (usable('date_from') && usable('date_to')) return null;
  return 'у шаблоні недоступні фільтри «Дата початку» і «Дата кінця», тому автоматичний звітний період неможливий — оберіть «Фіксовані параметри»';
}

// Параметри підписки: для динамічного періоду дати не зберігаються (обчислюються під час кожного запуску),
// але перевірка виконується з датами найближчого запуску, щоб обов'язкові поля та типи були коректні.
export async function resolveSubscriptionParameters(template, raw, schedule, now = new Date()) {
  const input = raw === undefined || raw === null ? {} : raw;
  if (typeof input !== 'object' || Array.isArray(input))
    throw new ValidationError('Некоректні параметри звіту');
  if (schedule.report_period === 'fixed') return (await resolveParameters(template, input)).stored;
  const problem = periodProblem(template);
  if (problem) throw new ValidationError(problem[0].toUpperCase() + problem.slice(1), 'report_period');
  const { date_from, date_to, ...rest } = input;
  const period = reportPeriod(schedule.report_period, initialRun(schedule, now));
  const { stored } = await resolveParameters(template, { ...rest, ...period });
  delete stored.date_from;
  delete stored.date_to;
  return stored;
}

// Повні параметри для запуску slot: збережені + обчислений звітний період. Перевіряє, що шаблон досі
// сумісний із налаштуваннями підписки; інакше — ValidationError (помилка конфігурації, без SMTP-повторів).
export async function runParameters(template, subscription, slot) {
  const dynamic = subscription.report_period && subscription.report_period !== 'fixed';
  if (!dynamic) {
    await resolveParameters(template, subscription.parameters);
    return { params: subscription.parameters, period: null };
  }
  const problem = periodProblem(template);
  if (problem) throw new ValidationError(problem[0].toUpperCase() + problem.slice(1));
  const period = reportPeriod(subscription.report_period, slot);
  const params = { ...subscription.parameters, ...period };
  const { filters } = await resolveParameters(template, params);
  // Остання гарантія: звіт не формується без фільтра дат обчисленого періоду.
  if (filters.date_from !== period.date_from || filters.date_to !== period.date_to)
    throw new ValidationError('Фільтр дат звітного періоду не застосовано');
  return { params, period };
}

// Чому підписка потребує уваги користувача (null — усе гаразд). Перевіряється поточний стан шаблону,
// а не лише останній запис журналу: після виправлення налаштувань попередження зникає одразу.
export async function attentionFor(row, template) {
  if (row.template_archived) return 'Шаблон перенесено в архів — розсилка неможлива';
  if (!row.template_published)
    return 'Шаблон зараз не опублікований — листи не надсилаються, доки його не опублікують знову';
  if (!template) return null;
  const dynamic = row.report_period && row.report_period !== 'fixed';
  if (!dynamic && row.last_status !== 'config_error') return null;
  try {
    await runParameters(template, row, initialRun(row, new Date()) || new Date());
    return null;
  } catch (err) {
    if (err instanceof ValidationError) return 'Налаштування потребують уваги: ' + err.message;
    throw err;
  }
}

export function requireSchedule(supported) {
  if (!supported) throw new HttpError(503, MIGRATION_MESSAGE);
}
