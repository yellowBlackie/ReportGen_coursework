import cron from 'node-cron';
import nodemailer from 'nodemailer';
import { pool, query } from './db.js';
import { getTemplate, makeReportHtml } from './service.js';
import { toPdf } from './pdf.js';
import { scheduleSupported, runParameters } from './subscriptions.js';
import { ValidationError } from './errors.js';
import { activeTemplateFilter } from './archive.js';
import { formatUaDate } from './template.js';
import {
  kyivToUtc,
  kyivLabel,
  slotKey,
  initialRun,
  nextOccurrence,
  latestOccurrence,
  isTemporarySmtpError,
  RETRY_DELAYS_MIN,
  CATCH_UP_MS,
} from './schedule.js';
let running = false;
export function kyivTime(date = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Kyiv',
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const p = Object.fromEntries(fmt.formatToParts(date).map(p => [p.type, p.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}`, weekday: p.weekday };
}
export function createSmtpTransport() {
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: Number(process.env.SMTP_PORT) === 465,
    auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
  });
}
// Момент «зараз»: Date, або (для сумісності з тестами) київський час {date,time}.
function toInstant(now) {
  if (now instanceof Date) return now;
  if (now && typeof now === 'object' && now.date && now.time) {
    const [y, m, d] = now.date.split('-').map(Number),
      [h, mi] = now.time.split(':').map(Number);
    return kyivToUtc(y, m, d, h, mi);
  }
  return new Date();
}

// Параметри потрібні лише для тестів (mock-транспорт, підміна генерації PDF і часу);
// у робочому режимі використовуються SMTP із server/.env, справжній toPdf і поточний час.
// Захист від паралельної обробки: прапорець у процесі, advisory-блокування PostgreSQL між процесами
// і захоплення кожного запуску умовним UPDATE (next_run_at має збігатися з прочитаним значенням).
export async function runScheduledMail({ transport, renderPdf = toPdf, now } = {}) {
  if (running) return;
  running = true;
  // БД недоступна: перевірка відкладається до наступного тику (раз на хвилину), причина — у журналі.
  const client = await pool.connect().catch(err => {
    console.error('Scheduler: БД недоступна, перевірку розсилок відкладено:', err.message);
    return null;
  });
  if (!client) {
    running = false;
    return;
  }
  try {
    const lock = await client.query('SELECT pg_try_advisory_lock(720502) AS locked');
    if (!lock.rows[0]?.locked) return;
    try {
      if (await scheduleSupported()) await runDue({ transport, renderPdf, at: toInstant(now) });
      else
        await runLegacy({
          transport,
          renderPdf,
          now: now && !(now instanceof Date) ? now : kyivTime(now || new Date()),
        });
    } finally {
      await client.query('SELECT pg_advisory_unlock(720502)');
    }
  } catch (err) {
    console.error('Scheduler error', err.message);
  } finally {
    client.release();
    running = false;
  }
}

// ---- Розклад на основі next_run_at (міграція 005) ----
async function runDue({ transport, renderPdf, at }) {
  await recoverInterrupted(at);
  // Нові, змінені або відновлені підписки: найближчий запуск не раніше за поточну хвилину.
  // Уже виконаний запуск (last_run_key, зокрема зі старої схеми до міграції 005) не повторюється.
  const fresh = await query(
    'SELECT id,frequency,day_of_week,day_of_month,send_at,last_run_key FROM subscriptions WHERE active AND next_run_at IS NULL',
  );
  for (const s of fresh.rows)
    await query(
      'UPDATE subscriptions SET next_run_at=$2,retry_slot=NULL,retry_attempt=0 WHERE id=$1 AND active AND next_run_at IS NULL',
      [s.id, initialRun(s, at)],
    );
  const due = await query(
    `SELECT s.*,u.email,u.role,u.is_blocked,t.is_published FROM subscriptions s JOIN users u ON u.id=s.user_id JOIN templates t ON t.id=s.template_id
  WHERE s.active AND s.next_run_at<=$1 ORDER BY s.next_run_at LIMIT 200`,
    [at],
  );
  for (const s of due.rows) await processDue(s, { transport, renderPdf, at });
}
// Відновлення після аварійного завершення процесу планувальника.
// Кожен захоплений запуск одразу має запис у журналі: processing (формування звіту, SMTP ще не викликався)
// або sending (виклик SMTP почався). Якщо процес аварійно завершився, такий запис лишається незавершеним.
// Функція виконується під advisory-блокуванням планувальника, тому інший процес зараз не працює і всі
// незавершені записи належать процесам, що вже завершилися.
//  - processing: лист точно не надсилався — запуск повторюється (в межах 3 спроб і 24 год, поки не настав
//    наступний плановий запуск і підписку не змінено);
//  - sending: невідомо, чи SMTP-сервер прийняв лист, — повтор не виконується, щоб не продублювати лист.
const PROCESSING_RE =
  /^Формування звіту за запуск (\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}) \(спроба (\d) з 3\)/;
const INTERRUPTED = 'Формування звіту перервано аварійним завершенням планувальника (лист не надсилався)';
async function recoverInterrupted(at) {
  const { rows } =
    await query(`SELECT l.id AS log_id,l.status AS log_status,l.details AS log_details,s.id,s.active,s.next_run_at
  FROM mail_logs l LEFT JOIN subscriptions s ON s.id=l.subscription_id WHERE l.status IN ('processing','sending') ORDER BY l.created_at`);
  for (const r of rows) {
    const finish = details =>
      query(
        "UPDATE mail_logs SET status='error',details=$2,created_at=now() WHERE id=$1 AND status IN ('processing','sending')",
        [r.log_id, details.slice(0, 700)],
      );
    if (r.log_status === 'sending') {
      await finish(
        'Процес планувальника аварійно завершився під час надсилання листа — невідомо, чи його доставлено. Повторне надсилання не виконується, щоб не продублювати лист',
      );
      continue;
    }
    const m = PROCESSING_RE.exec(r.log_details || '');
    const slot = m && kyivToUtc(+m[1], +m[2], +m[3], +m[4], +m[5]);
    const attempt = m ? Number(m[6]) : RETRY_DELAYS_MIN.length + 1; // номер перерваної спроби (1…3)
    let reason = '';
    if (!r.id || !r.active) reason = '; підписку призупинено або видалено — повтор не виконується';
    else if (!slot || attempt > RETRY_DELAYS_MIN.length) reason = `; спроб: ${attempt}, повтори вичерпано`;
    else if (at.getTime() - slot.getTime() > CATCH_UP_MS)
      reason = '; запуск застарів (понад 24 год) — повтор не виконується';
    else if (!r.next_run_at || new Date(r.next_run_at) <= at)
      reason = '; розклад змінено або настав наступний запуск — повтор не виконується';
    if (!reason) {
      // Повтор одразу на цьому тику. Перенесення розкладу й оновлення журналу — одним атомарним запитом.
      const retried = await query(
        `WITH u AS (UPDATE subscriptions SET next_run_at=$2,retry_slot=$3,retry_attempt=$4 WHERE id=$1 AND active AND next_run_at=$5 RETURNING id)
    UPDATE mail_logs SET status='retry',details=$7,created_at=now() WHERE id=$6 AND status='processing' AND EXISTS(SELECT 1 FROM u) RETURNING id`,
        [
          r.id,
          at,
          slot,
          attempt,
          r.next_run_at,
          r.log_id,
          `${INTERRUPTED} (спроба ${attempt} з 3). Повтор о ${kyivLabel(at)}`,
        ],
      );
      if (retried.rowCount) continue;
      reason = '; розклад змінено — повтор не виконується';
    }
    await finish(INTERRUPTED + reason);
  }
}
class PermanentError extends Error {}
// Запуск свідомо не виконується (шаблон не опублікований, обліковий запис заблоковано): статус skipped, без повторів.
class SkipError extends Error {}
// Налаштування підписки несумісні з поточним шаблоном: статус config_error, без повторів.
class ConfigError extends Error {}
async function processDue(s, { transport, renderPdf, at }) {
  const atMs = at.getTime(),
    isRetry = Boolean(s.retry_slot);
  // Запланований запуск, до якого належить ця спроба. Для пропущених запусків береться останній,
  // що вже настав: надсилається один лист, а період обчислюється від його запланованого часу.
  let slot = isRetry ? new Date(s.retry_slot) : latestOccurrence(s, at);
  if (!slot || slot < new Date(s.next_run_at)) slot = new Date(s.next_run_at);
  const nextRegular = nextOccurrence(s, new Date(Math.max(slot.getTime(), atMs) + 60000));
  const attempt = isRetry ? s.retry_attempt : 0;
  // Цей слот уже виконано (наприклад, старим планувальником до міграції 005): лише переносимо розклад далі.
  if (!isRetry && s.last_run_key && String(s.last_run_key).trim() === slotKey(slot)) {
    await query(
      'UPDATE subscriptions SET next_run_at=$3,retry_slot=NULL,retry_attempt=0 WHERE id=$1 AND active AND next_run_at=$2',
      [s.id, s.next_run_at, nextRegular],
    );
    return;
  }
  // Захоплення: переносимо next_run_at до відправлення. Якщо інший процес або користувач уже змінив підписку,
  // рядок не оновиться і цей запуск пропускається — лист не дублюється.
  // Звичайний запуск додатково не захоплюється, якщо цей самий слот уже виконано (last_run_key).
  // Разом із захопленням (одним запитом, атомарно) створюється запис журналу processing — після аварійного
  // завершення процесу запуск не зникає безслідно (див. recoverInterrupted).
  const claim = await query(
    `WITH c AS (UPDATE subscriptions SET next_run_at=$3,retry_slot=NULL,retry_attempt=0,last_run_key=$4
  WHERE id=$1 AND active AND next_run_at=$2${isRetry ? '' : ' AND last_run_key IS DISTINCT FROM $4'} RETURNING id)
  INSERT INTO mail_logs(subscription_id,status,details) SELECT id,'processing',$5 FROM c RETURNING id`,
    [
      s.id,
      s.next_run_at,
      nextRegular,
      slotKey(slot),
      `Формування звіту за запуск ${kyivLabel(slot)} (спроба ${attempt + 1} з 3)`,
    ],
  );
  if (!claim.rowCount) return;
  const logId = claim.rows[0].id;
  // Підсумок запуску записується в той самий рядок журналу (якщо підписку тим часом видалили — рядка вже немає).
  const log = (status, details) =>
    query('UPDATE mail_logs SET status=$2,details=$3,created_at=now() WHERE id=$1', [
      logId,
      status,
      String(details).slice(0, 700),
    ]);
  if (!isRetry && atMs - slot.getTime() > CATCH_UP_MS) {
    await log(
      'skipped',
      `Запуск ${kyivLabel(slot)} пропущено: сервер не працював у запланований час (догінний лист — лише протягом 24 год). Наступний запуск: ${kyivLabel(nextRegular)}`,
    );
    return;
  }
  try {
    if (s.is_blocked) throw new SkipError('Обліковий запис заблоковано — звіт не надіслано');
    if (!s.is_published)
      throw new SkipError(
        `Шаблон не опублікований — звіт за ${kyivLabel(slot)} не надіслано. Розсилка продовжиться за розкладом після повторної публікації`,
      );
    if (!transport && !process.env.SMTP_HOST) throw new PermanentError('SMTP not configured');
    const user = { id: s.user_id, email: s.email, role: s.role };
    const t = await getTemplate(s.template_id, user);
    if (!t) throw new SkipError('Шаблон недоступний (перенесено в архів) — звіт не надіслано');
    let run;
    try {
      run = await runParameters(t, s, slot);
    } catch (err) {
      if (err instanceof ValidationError)
        throw new ConfigError('Налаштування підписки потребують уваги: ' + err.message);
      throw err;
    }
    const period = run.period;
    const pdf = await renderPdf(await makeReportHtml(t, user, run.params));
    // Остання перевірка перед відправленням: підписку не призупинено й не видалено, шаблон не архівовано.
    const still = await query(
      `SELECT 1 FROM subscriptions s JOIN templates t ON t.id=s.template_id WHERE s.id=$1 AND s.active AND t.is_published${await activeTemplateFilter('t')}`,
      [s.id],
    );
    if (!still.rowCount)
      throw new SkipError('Розсилку скасовано: підписку призупинено або шаблон став недоступним');
    // Дати періоду для читача — у форматі ДД.ММ.РРРР, як у PDF; параметри звіту лишаються в ISO.
    const text =
      'Автоматично сформований звіт у вкладенні.' +
      (period
        ? `\nЗвітний період: ${formatUaDate(period.date_from)} — ${formatUaDate(period.date_to)}.`
        : '');
    // З цього моменту результат невідомий до відповіді SMTP: після аварії такий запуск не повторюється.
    await query("UPDATE mail_logs SET status='sending' WHERE id=$1", [logId]);
    try {
      await (transport || createSmtpTransport()).sendMail({
        from: process.env.SMTP_FROM,
        to: s.email,
        subject: `Звіт: ${t.name}`,
        text,
        attachments: [{ filename: 'report.pdf', content: pdf }],
      });
    } catch (err) {
      err.smtp = true;
      throw err;
    }
    await log('sent', attempt ? `Надіслано з ${attempt + 1}-ї спроби` : '');
  } catch (err) {
    const message = String(err.message);
    if (err instanceof SkipError) return log('skipped', message);
    if (err instanceof ConfigError) return log('config_error', message);
    // Повторюються лише тимчасові збої SMTP і не частіше, ніж до наступного планового запуску.
    if (err.smtp && isTemporarySmtpError(err) && attempt < RETRY_DELAYS_MIN.length) {
      const retryAt = new Date(atMs + RETRY_DELAYS_MIN[attempt] * 60000);
      if (!nextRegular || retryAt < nextRegular) {
        // Перенесення на повтор і запис у журнал — одним атомарним запитом.
        const updated = await query(
          `WITH u AS (UPDATE subscriptions SET next_run_at=$2,retry_slot=$3,retry_attempt=$4 WHERE id=$1 AND active AND next_run_at=$5 RETURNING id)
     UPDATE mail_logs SET status='retry',details=$7,created_at=now() WHERE id=$6 AND EXISTS(SELECT 1 FROM u) RETURNING id`,
          [
            s.id,
            retryAt,
            slot,
            attempt + 1,
            nextRegular,
            logId,
            `Тимчасовий збій SMTP (спроба ${attempt + 1} з 3). Повтор о ${kyivLabel(retryAt)}: ${message}`.slice(
              0,
              700,
            ),
          ],
        );
        if (updated.rowCount) return;
      }
    }
    const exhausted =
      err.smtp && isTemporarySmtpError(err) ? ` (спроб: ${attempt + 1}, повтори вичерпано)` : '';
    await log('error', exhausted ? message + exhausted : message);
  }
}

// ---- Попередня поведінка (БД без міграції 005): щодня або щопонеділка в заданий час ----
async function runLegacy({ transport, renderPdf, now }) {
  const subs = await query(
    `SELECT s.*, u.email,u.role,u.is_blocked,u.token_version,t.is_published FROM subscriptions s JOIN users u ON u.id=s.user_id JOIN templates t ON t.id=s.template_id WHERE s.active AND s.send_at=$1 AND (s.frequency='daily' OR $2='Mon')`,
    [now.time, now.weekday],
  );
  for (const s of subs.rows) {
    const key = now.date + 'T' + now.time;
    if (s.last_run_key === key) continue;
    // Запуск захоплюється до надсилання: після перезапуску процесу в ту саму хвилину лист не дублюється.
    const claim = await query(
      'UPDATE subscriptions SET last_run_key=$1 WHERE id=$2 AND last_run_key IS DISTINCT FROM $1 RETURNING id',
      [key, s.id],
    );
    if (!claim.rowCount) continue;
    let status = 'sent',
      details = '';
    try {
      if (s.is_blocked || !s.is_published) throw new Error('Account blocked or template not published');
      if (!transport && !process.env.SMTP_HOST) throw new Error('SMTP not configured');
      const user = { id: s.user_id, email: s.email, role: s.role };
      const t = await getTemplate(s.template_id, user);
      if (!t) throw new Error('Template unavailable');
      const pdf = await renderPdf(await makeReportHtml(t, user, s.parameters));
      await (transport || createSmtpTransport()).sendMail({
        from: process.env.SMTP_FROM,
        to: s.email,
        subject: `Звіт: ${t.name}`,
        text: 'Автоматично сформований звіт у вкладенні.',
        attachments: [{ filename: 'report.pdf', content: pdf }],
      });
    } catch (err) {
      status = 'error';
      details = String(err.message).slice(0, 700);
    }
    await query('INSERT INTO mail_logs(subscription_id,status,details) VALUES($1,$2,$3)', [
      s.id,
      status,
      details,
    ]).catch(err => {
      if (err.code !== '23503') throw err;
    });
  }
}
// ---- Звернення до БД лише перед запусками (розгортання на безкоштовному Neon) ----
// Щохвилинний тик не звертається до БД, доки не настав час найближчого запуску (next_run_at, зокрема повтору)
// або планової повторної перевірки (SCHEDULER_RECHECK_MIN, типово 60 хв). Тоді БД може «засинати» між запусками.
// Зміни підписок через API цього процесу скидають кеш (wakeScheduler), тож нові й змінені розсилки
// перевіряються вже на наступному тику. Без міграції 005 (старий розклад) перевірка — щохвилини, як раніше.
const RECHECK_MS = Math.max(1, Number.parseInt(process.env.SCHEDULER_RECHECK_MIN, 10) || 60) * 60000;
let nextCheckAt = 0,
  wakeSeq = 0;
export function wakeScheduler() {
  nextCheckAt = 0;
  wakeSeq++;
}
export const schedulerState = () => ({ nextCheckAt: nextCheckAt ? new Date(nextCheckAt) : null });
async function computeNextCheck(now) {
  try {
    if (!(await scheduleSupported())) return 0;
    const {
      rows: [r],
    } = await query(
      'SELECT min(next_run_at) AS due,count(*) FILTER (WHERE next_run_at IS NULL)::int AS fresh FROM subscriptions WHERE active',
    );
    if (r.fresh) return 0;
    const cap = now.getTime() + RECHECK_MS;
    return r.due ? Math.min(new Date(r.due).getTime(), cap) : cap;
  } catch {
    return 0;
  } // БД недоступна — повторна спроба на наступному тику
}
// Один тик планувальника. Повертає true, якщо виконувалась перевірка в БД (options — як у runScheduledMail, для тестів).
export async function schedulerTick(now = new Date(), options = {}) {
  if (nextCheckAt && now.getTime() < nextCheckAt) return false;
  nextCheckAt = 0;
  const seq = wakeSeq;
  await runScheduledMail({ ...options, now });
  const next = await computeNextCheck(now);
  // Якщо під час перевірки підписку змінили (wakeScheduler), кеш лишається скинутим — перевірка на наступному тику.
  if (seq === wakeSeq) nextCheckAt = next;
  return true;
}
// node-cron 4: schedule() створює й одразу запускає задачу; noOverlap пропускає запуск,
// якщо попередній ще не завершився (додатково до прапорця running).
export function startScheduler() {
  return cron.schedule('* * * * *', () => schedulerTick(), { noOverlap: true, name: 'reportgen-mail' });
}
