// P2-D: планувальник із розкладом next_run_at — динамічні періоди, пропущені запуски, повтори SMTP,
// захист від дублювання, переходи часу. Лише тестова БД і mock-транспорт: реальні листи не надсилаються.
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from './support/harness.js';
import { kyivToUtc } from '../src/schedule.js';

const h = await createHarness();
const { runScheduledMail } = h.skip ? {} : await import('../src/scheduler.js');

const K = (y, m, d, hh, mi, sec = 0) => new Date(kyivToUtc(y, m, d, hh, mi).getTime() + sec * 1000);
const fakePdf = () => {
  const calls = [];
  const fn = async html => {
    calls.push(html);
    return Buffer.from('%PDF-1.4 test');
  };
  fn.calls = calls;
  return fn;
};
// Mock-транспорт: fail — функція (номер спроби) → помилка або null.
function transport(fail = () => null) {
  const sent = [];
  let calls = 0;
  return {
    sent,
    get calls() {
      return calls;
    },
    async sendMail(msg) {
      calls++;
      const err = fail(calls);
      if (err) throw err;
      sent.push(msg);
      return { messageId: String(calls) };
    },
  };
}
const smtpError = (responseCode, message = `${responseCode} SMTP error`) =>
  Object.assign(new Error(message), { responseCode });

describe('Планувальник P2-D', { skip: h.skip }, () => {
  let admin,
    user,
    template,
    n = 0;
  before(() => h.start());
  after(() => h.stop());
  beforeEach(async () => {
    await h.resetDb();
    admin = await h.createUser(`padmin${n}@p2d.test`, { role: 'admin' });
    user = await h.createUser(`preader${n++}@p2d.test`);
    template = await h.createTemplate(admin, { published: true });
    await h.query(`INSERT INTO sales(document_no,customer,department,amount,sold_at) VALUES
   ('SF-BEFORE','А','Опт',10,'2026-11-08'),('SF-MON','Б','Опт',20,'2026-11-09'),('SF-SUN','В','Опт',30,'2026-11-15'),
   ('SF-AFTER','Г','Опт',40,'2026-11-16'),('SF-1116','Д','Опт',50,'2026-11-16'),('SF-1117','Е','Опт',60,'2026-11-17')`);
  });
  async function subscribe(body) {
    const r = await h.api('POST', '/api/subscriptions', {
      user,
      body: { template_id: template.id, ...body },
    });
    assert.equal(r.status, 201, r.text);
    return r.json.subscription;
  }
  const run = (now, t, pdf = fakePdf()) => runScheduledMail({ transport: t, renderPdf: pdf, now });
  const logs = async () => (await h.query('SELECT status,details FROM mail_logs ORDER BY created_at')).rows;
  const row = async id => (await h.query('SELECT * FROM subscriptions WHERE id=$1', [id])).rows[0];

  test('щопонеділка — звіт за попередній календарний тиждень; повторний тик не дублює', async () => {
    const s = await subscribe({
      frequency: 'weekly',
      day_of_week: 1,
      send_at: '09:00',
      report_period: 'previous_week',
    });
    const t = transport(),
      pdf = fakePdf();
    await run(K(2026, 11, 15, 12, 0), t, pdf);
    assert.equal((await row(s.id)).next_run_at.toISOString(), K(2026, 11, 16, 9, 0).toISOString());
    await run(K(2026, 11, 16, 8, 59), t, pdf);
    assert.equal(t.sent.length, 0);
    await run(K(2026, 11, 16, 9, 0), t, pdf);
    await run(K(2026, 11, 16, 9, 0, 30), t, pdf);
    await run(K(2026, 11, 16, 9, 1), t, pdf);
    assert.equal(t.sent.length, 1);
    assert.match(t.sent[0].text, /Звітний період: 09\.11\.2026 — 15\.11\.2026/);
    const html = pdf.calls[0];
    assert.match(html, /SF-MON/);
    assert.match(html, /SF-SUN/);
    assert.doesNotMatch(html, /SF-BEFORE|SF-AFTER/, 'дані поза періодом не потрапляють у звіт');
    assert.deepEqual(await logs(), [{ status: 'sent', details: '' }]);
    assert.equal((await row(s.id)).next_run_at.toISOString(), K(2026, 11, 23, 9, 0).toISOString());
  });

  test('щомісячна на 31 число: 28 лютого, потім 31 березня — по одному листу', async () => {
    await subscribe({
      frequency: 'monthly',
      day_of_month: 31,
      send_at: '09:00',
      report_period: 'previous_month',
    });
    const t = transport();
    await run(K(2027, 2, 1, 0, 0), t);
    await run(K(2027, 2, 28, 9, 0), t);
    await run(K(2027, 3, 28, 9, 0), t);
    await run(K(2027, 3, 30, 9, 0), t);
    assert.equal(t.sent.length, 1);
    assert.match(t.sent[0].text, /01\.01\.2027 — 31\.01\.2027/);
    await run(K(2027, 3, 31, 9, 0), t);
    assert.equal(t.sent.length, 2);
    assert.match(t.sent[1].text, /01\.02\.2027 — 28\.02\.2027/);
  });

  test('лист: період через межу років і високосний лютий — ДД.ММ.РРРР у тексті; тема — назва шаблону', async () => {
    await subscribe({
      frequency: 'weekly',
      day_of_week: 1,
      send_at: '09:00',
      report_period: 'previous_week',
    });
    await subscribe({
      frequency: 'monthly',
      day_of_month: 1,
      send_at: '09:00',
      report_period: 'previous_month',
    });
    const t = transport();
    await run(K(2027, 1, 3, 12, 0), t);
    await run(K(2027, 1, 4, 9, 0), t); // понеділок: попередній тиждень 28.12.2026 — 03.01.2027
    assert.equal(t.sent.length, 1);
    assert.match(t.sent[0].text, /Звітний період: 28\.12\.2026 — 03\.01\.2027\./);
    assert.equal(t.sent[0].subject, `Звіт: ${template.name}`);
    await run(K(2028, 2, 28, 12, 0), t);
    await run(K(2028, 3, 1, 9, 0), t); // 1 березня 2028: попередній місяць — високосний лютий
    const leap = t.sent.find(m => /29\.02\.2028/.test(m.text));
    assert.ok(leap, t.sent.map(m => m.text).join('\n'));
    assert.match(leap.text, /Звітний період: 01\.02\.2028 — 29\.02\.2028\./);
    for (const m of t.sent) assert.doesNotMatch(m.text, /\d{4}-\d{2}-\d{2}/, 'у тексті листа немає дат ISO');
  });

  test('пропущений запуск (простій < 24 год): один догінний лист, період — від запланованого часу', async () => {
    const s = await subscribe({ frequency: 'daily', send_at: '09:00', report_period: 'previous_day' });
    const t = transport();
    await run(K(2026, 11, 17, 8, 0), t);
    await run(K(2026, 11, 18, 8, 30), t); // сервер «прокинувся» через 23,5 год після запуску 17.11 09:00
    assert.equal(t.sent.length, 1);
    assert.match(
      t.sent[0].text,
      /16\.11\.2026 — 16\.11\.2026/,
      'період від запланованого 17.11, а не від фактичного 18.11',
    );
    assert.equal((await row(s.id)).next_run_at.toISOString(), K(2026, 11, 18, 9, 0).toISOString());
    await run(K(2026, 11, 18, 9, 0), t);
    assert.equal(t.sent.length, 2);
    assert.match(t.sent[1].text, /17\.11\.2026 — 17\.11\.2026/);
  });

  test('кілька пропущених запусків поспіль — лише один лист за останній слот', async () => {
    await subscribe({ frequency: 'daily', send_at: '09:00', report_period: 'previous_day' });
    const t = transport();
    await run(K(2026, 11, 10, 8, 0), t);
    await run(K(2026, 11, 15, 12, 0), t);
    await run(K(2026, 11, 15, 12, 1), t);
    assert.equal(t.sent.length, 1);
    assert.match(t.sent[0].text, /14\.11\.2026 — 14\.11\.2026/);
  });

  test('простій понад 24 год: запуск пропускається з записом skipped, наступний — за розкладом', async () => {
    const s = await subscribe({ frequency: 'weekly', day_of_week: 1, send_at: '09:00' });
    const t = transport();
    await run(K(2026, 11, 15, 12, 0), t);
    await run(K(2026, 11, 17, 12, 0), t);
    assert.equal(t.sent.length, 0);
    const [l] = await logs();
    assert.equal(l.status, 'skipped');
    assert.match(l.details, /2026-11-16 09:00 пропущено/);
    assert.equal((await row(s.id)).next_run_at.toISOString(), K(2026, 11, 23, 9, 0).toISOString());
    await run(K(2026, 11, 23, 9, 0), t);
    assert.equal(t.sent.length, 1);
  });

  test('тимчасовий збій SMTP: повтори через 15 і 60 хв, не більше 3 спроб, без нескінченних повторів', async () => {
    const s = await subscribe({ frequency: 'daily', send_at: '09:00' });
    const t = transport(() => smtpError(421, '421 Service not available'));
    await run(K(2026, 11, 18, 8, 0), t);
    await run(K(2026, 11, 18, 9, 0), t);
    assert.equal(t.calls, 1);
    let r = await row(s.id);
    assert.equal(r.next_run_at.toISOString(), K(2026, 11, 18, 9, 15).toISOString());
    assert.equal(r.retry_attempt, 1);
    await run(K(2026, 11, 18, 9, 10), t);
    assert.equal(t.calls, 1, 'до часу повтору — нічого');
    await run(K(2026, 11, 18, 9, 15), t);
    assert.equal(t.calls, 2);
    assert.equal((await row(s.id)).next_run_at.toISOString(), K(2026, 11, 18, 10, 15).toISOString());
    await run(K(2026, 11, 18, 10, 15), t);
    assert.equal(t.calls, 3);
    for (const at of [K(2026, 11, 18, 10, 30), K(2026, 11, 18, 12, 0), K(2026, 11, 18, 23, 0)])
      await run(at, t);
    assert.equal(t.calls, 3, 'повтори вичерпано');
    r = await row(s.id);
    assert.equal(r.next_run_at.toISOString(), K(2026, 11, 19, 9, 0).toISOString());
    assert.equal(r.retry_attempt, 0);
    assert.equal(r.retry_slot, null);
    const l = await logs();
    assert.deepEqual(
      l.map(x => x.status),
      ['retry', 'retry', 'error'],
    );
    assert.match(l[2].details, /повтори вичерпано/);
    // Наступного дня — звичайний запуск.
    const ok = transport();
    await run(K(2026, 11, 19, 9, 0), ok);
    assert.equal(ok.sent.length, 1);
  });

  test('повтор після тимчасового збою вдається — один лист; період від запланованого слоту', async () => {
    await subscribe({ frequency: 'daily', send_at: '09:00', report_period: 'previous_day' });
    const t = transport(c => (c === 1 ? Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }) : null));
    await run(K(2026, 11, 18, 8, 0), t);
    await run(K(2026, 11, 18, 9, 0), t);
    await run(K(2026, 11, 18, 9, 15), t);
    await run(K(2026, 11, 18, 9, 16), t);
    assert.equal(t.sent.length, 1);
    assert.match(t.sent[0].text, /17\.11\.2026 — 17\.11\.2026/);
    assert.deepEqual(
      (await logs()).map(x => [x.status, x.details.startsWith('Надіслано з 2-ї') || x.status !== 'sent']),
      [
        ['retry', true],
        ['sent', true],
      ],
    );
  });

  test('постійна помилка SMTP (550) не повторюється', async () => {
    const s = await subscribe({ frequency: 'daily', send_at: '09:00' });
    const t = transport(() => smtpError(550, '550 Mailbox unavailable'));
    await run(K(2026, 11, 18, 8, 0), t);
    await run(K(2026, 11, 18, 9, 0), t);
    await run(K(2026, 11, 18, 9, 15), t);
    await run(K(2026, 11, 18, 10, 15), t);
    assert.equal(t.calls, 1);
    assert.deepEqual(await logs(), [{ status: 'error', details: '550 Mailbox unavailable' }]);
    assert.equal((await row(s.id)).next_run_at.toISOString(), K(2026, 11, 19, 9, 0).toISOString());
  });

  test('паралельні запуски планувальника: один лист; advisory-блокування іншого процесу', async () => {
    await subscribe({ frequency: 'daily', send_at: '09:00' });
    const t = transport();
    await run(K(2026, 11, 18, 8, 0), t);
    await Promise.all([
      run(K(2026, 11, 18, 9, 0), t),
      run(K(2026, 11, 18, 9, 0), t),
      run(K(2026, 11, 18, 9, 0), t),
    ]);
    assert.equal(t.sent.length, 1);
    // Інший процес тримає блокування планувальника — цей екземпляр нічого не надсилає.
    const other = await h.pool.connect();
    try {
      await other.query('SELECT pg_advisory_lock(720502)');
      await run(K(2026, 11, 19, 9, 0), t);
      assert.equal(t.sent.length, 1);
    } finally {
      await other.query('SELECT pg_advisory_unlock(720502)');
      other.release();
    }
    await run(K(2026, 11, 19, 9, 0, 20), t);
    assert.equal(t.sent.length, 2);
  });

  test('шаблон знято з публікації: skipped із причиною, статус не змінюється, без надолужування після публікації', async () => {
    const s = await subscribe({ frequency: 'daily', send_at: '09:00' });
    const t = transport();
    await run(K(2026, 11, 18, 8, 0), t);
    await h.query('UPDATE templates SET is_published=false WHERE id=$1', [template.id]);
    await run(K(2026, 11, 18, 9, 0), t);
    assert.equal(t.sent.length, 0);
    const [l] = await logs();
    assert.equal(l.status, 'skipped');
    assert.match(l.details, /не опублікований/);
    assert.equal((await row(s.id)).active, true, 'статус підписки не змінено');
    await h.query('UPDATE templates SET is_published=true WHERE id=$1', [template.id]);
    await run(K(2026, 11, 18, 9, 30), t);
    await run(K(2026, 11, 18, 15, 0), t);
    assert.equal(t.sent.length, 0, 'пропущений запуск не надолужується');
    await run(K(2026, 11, 19, 9, 0), t);
    assert.equal(t.sent.length, 1);
  });

  test('фільтр дат приховано після створення: config_error, звіт не формується, без повторів', async () => {
    const s = await subscribe({ frequency: 'daily', send_at: '09:00', report_period: 'previous_day' });
    const t = transport(),
      pdf = fakePdf();
    await run(K(2026, 11, 18, 8, 0), t, pdf);
    await h.query(
      `UPDATE templates SET parameter_settings='{"fields":{"date_to":{"hidden":true}}}' WHERE id=$1`,
      [template.id],
    );
    await run(K(2026, 11, 18, 9, 0), t, pdf);
    await run(K(2026, 11, 18, 9, 15), t, pdf);
    await run(K(2026, 11, 18, 10, 15), t, pdf);
    assert.equal(t.calls, 0);
    assert.equal(pdf.calls.length, 0, 'звіт без фільтра дат не генерується');
    const l = await logs();
    assert.equal(l.length, 1);
    assert.equal(l[0].status, 'config_error');
    assert.match(l[0].details, /потребують уваги.*Дата/);
    const r = await row(s.id);
    assert.equal(r.retry_attempt, 0);
    assert.equal(r.next_run_at.toISOString(), K(2026, 11, 19, 9, 0).toISOString());
    const [v] = (await h.api('GET', '/api/subscriptions', { user })).json.subscriptions;
    assert.equal(v.last_status, 'config_error');
    assert.match(v.attention, /потребують уваги/);
  });

  test('призупинення або видалення під час генерації: лист не надсилається, планувальник не падає', async () => {
    const s = await subscribe({ frequency: 'daily', send_at: '09:00' });
    const t = transport();
    await run(K(2026, 11, 18, 8, 0), t);
    await run(K(2026, 11, 18, 9, 0), t, async () => {
      await h.query('UPDATE subscriptions SET active=false WHERE id=$1', [s.id]);
      return Buffer.from('%PDF');
    });
    assert.equal(t.calls, 0);
    assert.equal((await logs())[0].status, 'skipped');
    await h.query('UPDATE subscriptions SET active=true,next_run_at=NULL WHERE id=$1', [s.id]);
    await run(K(2026, 11, 19, 8, 0), t);
    await run(K(2026, 11, 19, 9, 0), t, async () => {
      await h.query('DELETE FROM mail_logs WHERE subscription_id=$1', [s.id]);
      await h.query('DELETE FROM subscriptions WHERE id=$1', [s.id]);
      return Buffer.from('%PDF');
    });
    assert.equal(t.calls, 0);
    assert.equal((await logs()).length, 0, 'журнал видаленої підписки не відновлюється');
  });

  test('архівування шаблону між запусками: підписку призупинено, лист не надсилається', async () => {
    await subscribe({ frequency: 'daily', send_at: '09:00' });
    const t = transport();
    await run(K(2026, 11, 18, 8, 0), t);
    assert.equal((await h.api('DELETE', '/api/templates/' + template.id, { user: admin })).status, 200);
    await run(K(2026, 11, 18, 9, 0), t);
    await run(K(2026, 11, 19, 9, 0), t);
    assert.equal(t.calls, 0);
  });

  test('сумісність зі старою схемою: слот, уже надісланий старим планувальником (last_run_key), не дублюється', async () => {
    const s = await subscribe({ frequency: 'daily', send_at: '09:00' });
    // Стан після міграції 005: старий планувальник щойно надіслав лист о 09:00, next_run_at ще не обчислено.
    await h.query("UPDATE subscriptions SET last_run_key='2026-11-18T09:00',next_run_at=NULL WHERE id=$1", [
      s.id,
    ]);
    const t = transport();
    await run(K(2026, 11, 18, 9, 0, 30), t);
    assert.equal(t.calls, 0);
    assert.equal((await row(s.id)).next_run_at.toISOString(), K(2026, 11, 19, 9, 0).toISOString());
    // Навіть якщо next_run_at вказує на вже виконаний слот — лише перенесення без листа.
    await h.query('UPDATE subscriptions SET next_run_at=$2 WHERE id=$1', [s.id, K(2026, 11, 18, 9, 0)]);
    await run(K(2026, 11, 18, 9, 0, 40), t);
    assert.equal(t.calls, 0);
    assert.equal((await row(s.id)).next_run_at.toISOString(), K(2026, 11, 19, 9, 0).toISOString());
    assert.equal((await logs()).length, 0);
    await run(K(2026, 11, 19, 9, 0), t);
    assert.equal(t.sent.length, 1);
  });

  test('редагування чи відновлення в ту саму хвилину після надсилання не дублює лист', async () => {
    const s = await subscribe({ frequency: 'daily', send_at: '09:00' });
    const t = transport();
    await run(K(2026, 11, 18, 8, 0), t);
    await run(K(2026, 11, 18, 9, 0), t);
    assert.equal(t.sent.length, 1);
    assert.equal(
      (
        await h.api('PATCH', '/api/subscriptions/' + s.id, {
          user,
          body: { send_at: '09:00', report_period: 'previous_day' },
        })
      ).status,
      200,
    );
    await run(K(2026, 11, 18, 9, 0, 40), t);
    await h.api('PATCH', '/api/subscriptions/' + s.id, { user, body: { active: false } });
    await h.api('PATCH', '/api/subscriptions/' + s.id, { user, body: { active: true } });
    await run(K(2026, 11, 18, 9, 0, 50), t);
    assert.equal(t.sent.length, 1);
    await run(K(2026, 11, 19, 9, 0), t);
    assert.equal(t.sent.length, 2);
  });

  test('після паузи пропущені запуски не надолужуються', async () => {
    const s = await subscribe({ frequency: 'daily', send_at: '09:00' });
    const t = transport();
    await run(K(2026, 11, 18, 8, 0), t);
    await h.api('PATCH', '/api/subscriptions/' + s.id, { user, body: { active: false } });
    await run(K(2026, 11, 18, 9, 0), t);
    await run(K(2026, 11, 19, 9, 0), t);
    await h.api('PATCH', '/api/subscriptions/' + s.id, { user, body: { active: true } });
    await run(K(2026, 11, 19, 12, 0), t);
    assert.equal(t.calls, 0);
    await run(K(2026, 11, 20, 9, 0), t);
    assert.equal(t.sent.length, 1);
  });

  test('перехід на літній час: щоденна 03:30 спрацьовує о 04:30 у день переходу, один раз', async () => {
    await subscribe({ frequency: 'daily', send_at: '03:30' });
    const t = transport();
    await run(K(2027, 3, 27, 12, 0), t);
    await run(new Date('2027-03-28T01:29:00Z'), t);
    assert.equal(t.calls, 0);
    await run(new Date('2027-03-28T01:30:00Z'), t);
    await run(new Date('2027-03-28T02:30:00Z'), t);
    assert.equal(t.sent.length, 1);
    await run(K(2027, 3, 29, 3, 30), t);
    assert.equal(t.sent.length, 2);
  });

  test('перехід на зимовий час: 03:30 настає двічі — лист надсилається один раз', async () => {
    await subscribe({ frequency: 'daily', send_at: '03:30' });
    const t = transport();
    await run(K(2026, 10, 24, 12, 0), t);
    await run(new Date('2026-10-25T00:30:00Z'), t); // перше 03:30 (UTC+3)
    await run(new Date('2026-10-25T01:30:00Z'), t); // друге 03:30 (UTC+2)
    await run(new Date('2026-10-25T05:00:00Z'), t);
    assert.equal(t.sent.length, 1);
    await run(new Date('2026-10-26T01:30:00Z'), t);
    assert.equal(t.sent.length, 2);
  });
});
