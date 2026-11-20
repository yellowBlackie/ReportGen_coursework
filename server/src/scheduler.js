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
// Тести передають київський час {date,time} замість Date.
function toInstant(now) {
  if (now instanceof Date) return now;
  if (now && typeof now === 'object' && now.date && now.time) {
    const [y, m, d] = now.date.split('-').map(Number),
      [h, mi] = now.time.split(':').map(Number);
    return kyivToUtc(y, m, d, h, mi);
  }
  return new Date();
}

// Параметри підміняються лише в тестах. Від паралельної обробки захищають прапорець running,
// advisory-блокування й умовний UPDATE кожного запуску.
export async function runScheduledMail({ transport, renderPdf = toPdf, now } = {}) {
  if (running) return;
  running = true;
  // Без БД перевірку відкладаємо до наступного тику.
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

// Розклад на основі next_run_at (міграція 005).
async function runDue({ transport, renderPdf, at }) {
  await recoverInterrupted(at);
  // Нові або змінені підписки; уже виконаний слот (last_run_key) не повторюється.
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
// Після аварії лишаються записи processing (лист не надсилався, запуск можна повторити)
// або sending (невідомо, чи лист доставлено, тому не повторюємо). Під advisory-блокуванням
// усі такі записи належать уже завершеним процесам.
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
    const attempt = m ? Number(m[6]) : RETRY_DELAYS_MIN.length + 1;
    let reason = '';
    if (!r.id || !r.active) reason = '; підписку призупинено або видалено — повтор не виконується';
    else if (!slot || attempt > RETRY_DELAYS_MIN.length) reason = `; спроб: ${attempt}, повтори вичерпано`;
    else if (at.getTime() - slot.getTime() > CATCH_UP_MS)
      reason = '; запуск застарів (понад 24 год) — повтор не виконується';
    else if (!r.next_run_at || new Date(r.next_run_at) <= at)
      reason = '; розклад змінено або настав наступний запуск — повтор не виконується';
    if (!reason) {
      // Повтор одразу на цьому тику; розклад і журнал оновлюються одним запитом.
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
// Свідомий пропуск запуску: skipped, без повторів.
class SkipError extends Error {}
// Налаштування несумісні з шаблоном: config_error, без повторів.
class ConfigError extends Error {}
async function processDue(s, { transport, renderPdf, at }) {
  const atMs = at.getTime(),
    isRetry = Boolean(s.retry_slot);
  // Із кількох пропущених запусків надсилаємо лише останній, і період рахується від нього.
  let slot = isRetry ? new Date(s.retry_slot) : latestOccurrence(s, at);
  if (!slot || slot < new Date(s.next_run_at)) slot = new Date(s.next_run_at);
  const nextRegular = nextOccurrence(s, new Date(Math.max(slot.getTime(), atMs) + 60000));
  const attempt = isRetry ? s.retry_attempt : 0;
  // Слот уже виконано (наприклад, до міграції 005) — лише переносимо розклад.
  if (!isRetry && s.last_run_key && String(s.last_run_key).trim() === slotKey(slot)) {
    await query(
      'UPDATE subscriptions SET next_run_at=$3,retry_slot=NULL,retry_attempt=0 WHERE id=$1 AND active AND next_run_at=$2',
      [s.id, s.next_run_at, nextRegular],
    );
    return;
  }
  // next_run_at переносимо до відправлення: якщо підписку вже змінили, рядок не оновиться і лист
  // не продублюється. Запис processing створюється тим самим запитом (див. recoverInterrupted).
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
  // Якщо підписку тим часом видалили, рядка журналу вже немає.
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
    // Поки формувався PDF, підписку могли призупинити, а шаблон — архівувати.
    const still = await query(
      `SELECT 1 FROM subscriptions s JOIN templates t ON t.id=s.template_id WHERE s.id=$1 AND s.active AND t.is_published${await activeTemplateFilter('t')}`,
      [s.id],
    );
    if (!still.rowCount)
      throw new SkipError('Розсилку скасовано: підписку призупинено або шаблон став недоступним');
    // У листі дати як у PDF (ДД.ММ.РРРР), у параметрах звіту лишається ISO.
    const text =
      'Автоматично сформований звіт у вкладенні.' +
      (period
        ? `\nЗвітний період: ${formatUaDate(period.date_from)} — ${formatUaDate(period.date_to)}.`
        : '');
    // Після цього статусу аварійний запуск уже не повторюється.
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
    // Повторюємо лише тимчасові збої SMTP і не пізніше наступного планового запуску.
    if (err.smtp && isTemporarySmtpError(err) && attempt < RETRY_DELAYS_MIN.length) {
      const retryAt = new Date(atMs + RETRY_DELAYS_MIN[attempt] * 60000);
      if (!nextRegular || retryAt < nextRegular) {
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

// Старий розклад для БД без міграції 005: щодня або щопонеділка.
async function runLegacy({ transport, renderPdf, now }) {
  const subs = await query(
    `SELECT s.*, u.email,u.role,u.is_blocked,u.token_version,t.is_published FROM subscriptions s JOIN users u ON u.id=s.user_id JOIN templates t ON t.id=s.template_id WHERE s.active AND s.send_at=$1 AND (s.frequency='daily' OR $2='Mon')`,
    [now.time, now.weekday],
  );
  for (const s of subs.rows) {
    const key = now.date + 'T' + now.time;
    if (s.last_run_key === key) continue;
    // Захоплюємо запуск до надсилання, щоб після перезапуску в ту саму хвилину лист не дублювався.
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
// Між запусками тик не звертається до БД, щоб безкоштовний Neon міг засинати. Після змін через API
// кеш скидає wakeScheduler; без міграції 005 перевірка щохвилинна.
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
    // БД недоступна — повторимо на наступному тику.
    return 0;
  }
}
// Повертає true, якщо тик звертався до БД.
export async function schedulerTick(now = new Date(), options = {}) {
  if (nextCheckAt && now.getTime() < nextCheckAt) return false;
  nextCheckAt = 0;
  const seq = wakeSeq;
  await runScheduledMail({ ...options, now });
  const next = await computeNextCheck(now);
  // Підписку змінили під час перевірки — кеш лишається скинутим.
  if (seq === wakeSeq) nextCheckAt = next;
  return true;
}
// У node-cron 4 schedule() одразу запускає задачу; noOverlap не дає запускам накладатися.
export function startScheduler() {
  return cron.schedule('* * * * *', () => schedulerTick(), { noOverlap: true, name: 'reportgen-mail' });
}
