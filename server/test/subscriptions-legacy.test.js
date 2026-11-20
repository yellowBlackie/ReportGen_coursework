// P2-D: сумісність зі схемою БД без міграції 005 (як у робочій БД до її застосування) і перехід на 005
// без дублювання листа. Колонки видаляються й повертаються ЛИШЕ в тестовій БД (перевіряє harness).
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHarness } from './support/harness.js';

const h = await createHarness();
const { runScheduledMail } = h.skip ? {} : await import('../src/scheduler.js');
const { resetScheduleCache, scheduleSupported } = h.skip ? {} : await import('../src/subscriptions.js');
const MIGRATION = new URL('../sql/migrations/005_subscription_schedule.sql', import.meta.url);

const fakePdf = async () => Buffer.from('%PDF-1.4 test');
function transport() {
  const sent = [];
  return {
    sent,
    async sendMail(m) {
      sent.push(m);
      return {};
    },
  };
}

describe('Підписки без міграції 005 і перехід на неї', { skip: h.skip }, () => {
  let user, template;
  before(async () => {
    await h.start();
    await h.resetDb();
    const db = (await h.query('SELECT current_database() AS d')).rows[0].d;
    assert.match(db, /_test$/);
    await h.query(`ALTER TABLE subscriptions DROP COLUMN day_of_week,DROP COLUMN day_of_month,DROP COLUMN report_period,
   DROP COLUMN next_run_at,DROP COLUMN retry_slot,DROP COLUMN retry_attempt`);
    await h.query(
      "ALTER TABLE subscriptions DROP CONSTRAINT subscriptions_frequency_check, ADD CONSTRAINT subscriptions_frequency_check CHECK (frequency IN ('daily','weekly'))",
    );
    resetScheduleCache();
    const admin = await h.createUser('lg-admin@t.test', { role: 'admin' });
    user = await h.createUser('lg-user@t.test');
    template = await h.createTemplate(admin, { published: true });
  });
  after(async () => {
    // Тестова БД повертається до повної схеми (ідемпотентна міграція).
    await h.query(await readFile(MIGRATION, 'utf8'));
    resetScheduleCache();
    await h.stop();
  });

  test('API працює як раніше: щодня/щопонеділка; розширений розклад — зрозуміла відповідь 503', async () => {
    assert.equal(await scheduleSupported(), false);
    const r = await h.api('POST', '/api/subscriptions', {
      user,
      body: { template_id: template.id, frequency: 'weekly', send_at: '09:00' },
    });
    assert.equal(r.status, 201, r.text);
    assert.deepEqual([r.json.subscription.day_of_week, r.json.subscription.report_period], [1, 'fixed']);
    assert.ok(r.json.subscription.next_run_at, 'наступний запуск показується й без міграції');
    for (const body of [
      { frequency: 'monthly', day_of_month: 5 },
      { frequency: 'weekly', day_of_week: 3 },
      { frequency: 'daily', report_period: 'previous_day' },
    ]) {
      const bad = await h.api('POST', '/api/subscriptions', {
        user,
        body: { template_id: template.id, ...body },
      });
      h.assertSafeError(bad, 503);
      assert.match(bad.json.error, /міграцію/);
    }
    const id = r.json.subscription.id;
    assert.equal(
      (await h.api('PATCH', '/api/subscriptions/' + id, { user, body: { active: false } })).status,
      200,
    );
    assert.equal(
      (await h.api('PATCH', '/api/subscriptions/' + id, { user, body: { active: true } })).status,
      200,
    );
    h.assertSafeError(
      await h.api('PATCH', '/api/subscriptions/' + id, { user, body: { send_at: '10:00' } }),
      503,
    );
    const list = await h.api('GET', '/api/subscriptions', { user });
    assert.equal(list.status, 200);
    assert.equal(list.json.schedule_supported, false);
  });

  test('старий планувальник надсилає щопонеділка; після застосування 005 той самий слот не дублюється', async () => {
    const t = transport();
    await runScheduledMail({
      transport: t,
      renderPdf: fakePdf,
      now: { date: '2026-11-16', time: '09:00', weekday: 'Mon' },
    });
    await runScheduledMail({
      transport: t,
      renderPdf: fakePdf,
      now: { date: '2026-11-16', time: '09:00', weekday: 'Mon' },
    });
    assert.equal(t.sent.length, 1);
    // Міграція 005 застосовується посеред тієї самої хвилини; наявні дані не змінюються.
    const before = (
      await h.query('SELECT id,frequency,send_at,parameters,active,last_run_key FROM subscriptions')
    ).rows;
    await h.query(await readFile(MIGRATION, 'utf8'));
    await h.query(await readFile(MIGRATION, 'utf8')); // повторне виконання безпечне
    resetScheduleCache();
    assert.equal(await scheduleSupported(), true);
    const afterRows = (
      await h.query(
        'SELECT id,frequency,send_at,parameters,active,last_run_key,day_of_week,report_period,next_run_at FROM subscriptions',
      )
    ).rows;
    assert.deepEqual(
      afterRows.map(({ day_of_week, report_period, next_run_at, ...r }) => r),
      before,
    );
    assert.deepEqual(
      afterRows.map(r => [r.day_of_week, r.report_period, r.next_run_at]),
      [[null, 'fixed', null]],
    );
    await runScheduledMail({ transport: t, renderPdf: fakePdf, now: new Date('2026-11-16T07:00:40Z') });
    assert.equal(t.sent.length, 1, 'слот 16.11 09:00 уже надіслано старим планувальником');
    await runScheduledMail({ transport: t, renderPdf: fakePdf, now: new Date('2026-11-17T07:00:00Z') });
    assert.equal(t.sent.length, 1, 'стара щотижнева підписка лишається щопонеділковою');
    await runScheduledMail({ transport: t, renderPdf: fakePdf, now: new Date('2026-11-23T07:00:00Z') });
    assert.equal(t.sent.length, 2);
    assert.deepEqual(
      (await h.query('SELECT status FROM mail_logs ORDER BY created_at')).rows.map(r => r.status),
      ['sent', 'sent'],
    );
  });
});
