// P2-D: API керування підписками — розклад, динамічний період, права доступу, ліміт, конкурентні операції.
// Лише тестова БД (reportgen_test); листи не надсилаються.
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from './support/harness.js';
import { kyivParts } from '../src/schedule.js';

const h = await createHarness();

describe('API підписок (P2-D)', { skip: h.skip }, () => {
  let admin,
    user,
    other,
    template,
    n = 0;
  before(() => h.start());
  after(() => h.stop());
  beforeEach(async () => {
    await h.resetDb();
    admin = await h.createUser(`admin${n}@sub.test`, { role: 'admin' });
    user = await h.createUser(`user${n}@sub.test`);
    other = await h.createUser(`other${n++}@sub.test`);
    template = await h.createTemplate(admin, { published: true });
  });
  const create = (body, owner = user) =>
    h.api('POST', '/api/subscriptions', { user: owner, body: { template_id: template.id, ...body } });
  const list = async (owner = user) => (await h.api('GET', '/api/subscriptions', { user: owner })).json;
  async function plainTemplate(published = true) {
    const { rows } = await h.query(
      "INSERT INTO templates(name,owner_id,source_type,content_html,is_published) VALUES('Без фільтра дат',$1,'html','<p>Менеджер: {{manager}}</p>',$2) RETURNING id",
      [admin.id, published],
    );
    return rows[0];
  }

  test('створення з повним розкладом: щотижня в п’ятницю о 18:15, наступний запуск за Києвом', async () => {
    const r = await create({
      frequency: 'weekly',
      day_of_week: 5,
      send_at: '18:15',
      report_period: 'previous_week',
      parameters: { department: '' },
    });
    assert.equal(r.status, 201, r.text);
    const s = r.json.subscription;
    assert.equal(s.frequency, 'weekly');
    assert.equal(s.day_of_week, 5);
    assert.equal(s.day_of_month, null);
    assert.equal(s.send_at, '18:15');
    assert.equal(s.report_period, 'previous_week');
    assert.equal(s.active, true);
    assert.equal(s.attention, null);
    assert.equal(s.own, true);
    const p = kyivParts(new Date(s.next_run_at));
    assert.equal(new Date(Date.UTC(p.y, p.m - 1, p.d)).getUTCDay(), 5, 'п’ятниця');
    assert.deepEqual([p.h, p.mi], [18, 15]);
    assert.ok(new Date(s.next_run_at) > new Date());
  });

  test('щомісячна підписка на 31 число та щоденна; день тижня для щомісячної ігнорується', async () => {
    const m = await create({ frequency: 'monthly', day_of_month: 31, day_of_week: 3, send_at: '07:30' });
    assert.equal(m.status, 201, m.text);
    assert.equal(m.json.subscription.day_of_month, 31);
    assert.equal(m.json.subscription.day_of_week, null);
    const d = await create({ frequency: 'daily', send_at: '23:59' });
    assert.equal(d.status, 201, d.text);
    assert.equal(d.json.subscription.day_of_week, null);
  });

  test('сумісність: запит без розкладу (як у старому клієнті) — щопонеділка 09:00, фіксовані параметри', async () => {
    const r = await create({ parameters: { date_from: '2026-10-01' } });
    assert.equal(r.status, 201, r.text);
    const s = r.json.subscription;
    assert.deepEqual(
      [s.frequency, s.day_of_week, s.send_at, s.report_period],
      ['weekly', 1, '09:00', 'fixed'],
    );
    assert.equal(s.parameters.date_from, '2026-10-01');
  });

  test('перевірка на сервері: некоректні періодичність, час, день, число, період — 400 із полем форми', async () => {
    const cases = [
      [{ frequency: 'hourly' }, 'frequency'],
      [{ frequency: 'daily', send_at: '25:00' }, 'send_at'],
      [{ frequency: 'daily', send_at: '9:00' }, 'send_at'],
      [{ frequency: 'daily', send_at: 12 }, 'send_at'],
      [{ frequency: 'weekly', day_of_week: 8 }, 'day_of_week'],
      [{ frequency: 'weekly', day_of_week: '1' }, 'day_of_week'],
      [{ frequency: 'monthly', day_of_month: 0 }, 'day_of_month'],
      [{ frequency: 'monthly', day_of_month: 32 }, 'day_of_month'],
      [{ report_period: 'last_year' }, 'report_period'],
    ];
    for (const [body, field] of cases) {
      const r = await create(body);
      h.assertSafeError(r, 400);
      assert.equal(r.json.field, field, JSON.stringify(body));
    }
    h.assertSafeError(await create({ parameters: { date_from: '2026-13-01' } }), 400);
    h.assertSafeError(await create({ parameters: ['x'] }), 400);
    assert.equal((await h.query('SELECT count(*)::int n FROM subscriptions')).rows[0].n, 0);
  });

  test('не можна підписатися на неопублікований, архівний, чужий чи неіснуючий шаблон', async () => {
    const draft = await h.createTemplate(other, { published: false });
    h.assertSafeError(await create({ template_id: draft.id }), 400);
    h.assertSafeError(await create({ template_id: draft.id }, other), 400); // власну чернетку теж ні — лише опубліковану
    const archived = await h.createTemplate(admin, { published: true });
    assert.equal((await h.api('DELETE', '/api/templates/' + archived.id, { user: admin })).status, 200);
    h.assertSafeError(await create({ template_id: archived.id }), 400);
    h.assertSafeError(await create({ template_id: '00000000-0000-4000-8000-000000000000' }), 400);
    assert.equal((await h.query('SELECT count(*)::int n FROM subscriptions')).rows[0].n, 0);
  });

  test('динамічний період: дати не зберігаються; шаблон без фільтра дат або з прихованою датою — відмова', async () => {
    const r = await create({
      frequency: 'monthly',
      day_of_month: 1,
      report_period: 'previous_month',
      parameters: { date_from: '2020-01-01', date_to: '2020-01-31' },
    });
    assert.equal(r.status, 201, r.text);
    assert.equal(r.json.subscription.parameters.date_from, undefined);
    assert.equal(r.json.subscription.parameters.date_to, undefined);
    const plain = await plainTemplate();
    const bad = await create({ template_id: plain.id, report_period: 'previous_day' });
    h.assertSafeError(bad, 400);
    assert.equal(bad.json.field, 'report_period');
    assert.equal(
      (await create({ template_id: plain.id, report_period: 'fixed', parameters: { manager: 'Іван' } }))
        .status,
      201,
      'фіксовані параметри дозволені',
    );
    await h.query(
      `UPDATE templates SET parameter_settings='{"fields":{"date_to":{"hidden":true}}}' WHERE id=$1`,
      [template.id],
    );
    const hidden = await create({ report_period: 'previous_week' });
    h.assertSafeError(hidden, 400);
    assert.equal(hidden.json.field, 'report_period');
  });

  test('редагування власної підписки: розклад, період і параметри; next_run_at перераховується', async () => {
    const s = (
      await create({ frequency: 'daily', send_at: '09:00', parameters: { date_from: '2026-01-01' } })
    ).json.subscription;
    await h.query(
      "UPDATE subscriptions SET next_run_at='2030-01-01T00:00:00Z',retry_slot=now(),retry_attempt=1 WHERE id=$1",
      [s.id],
    );
    const r = await h.api('PATCH', '/api/subscriptions/' + s.id, {
      user,
      body: {
        frequency: 'monthly',
        day_of_month: 30,
        send_at: '06:45',
        report_period: 'previous_month',
        parameters: { department: '' },
      },
    });
    assert.equal(r.status, 200, r.text);
    const u = r.json.subscription;
    assert.deepEqual(
      [u.frequency, u.day_of_month, u.send_at, u.report_period],
      ['monthly', 30, '06:45', 'previous_month'],
    );
    assert.equal(u.parameters.date_from, undefined);
    const {
      rows: [db],
    } = await h.query('SELECT next_run_at,retry_slot,retry_attempt FROM subscriptions WHERE id=$1', [s.id]);
    assert.deepEqual(
      [db.next_run_at, db.retry_slot, db.retry_attempt],
      [null, null, 0],
      'стан повторів скинуто',
    );
    const p = kyivParts(new Date(u.next_run_at));
    assert.deepEqual([p.h, p.mi], [6, 45]);
    // Часткове редагування зберігає решту налаштувань.
    const t = await h.api('PATCH', '/api/subscriptions/' + s.id, { user, body: { send_at: '07:00' } });
    assert.deepEqual(
      [t.json.subscription.frequency, t.json.subscription.day_of_month, t.json.subscription.send_at],
      ['monthly', 30, '07:00'],
    );
    // Некоректне редагування не змінює підписку.
    h.assertSafeError(
      await h.api('PATCH', '/api/subscriptions/' + s.id, { user, body: { day_of_month: 40 } }),
      400,
    );
    assert.equal(
      (await h.query('SELECT day_of_month FROM subscriptions WHERE id=$1', [s.id])).rows[0].day_of_month,
      30,
    );
  });

  test('призупинення й відновлення; next_run_at = null для призупиненої', async () => {
    const s = (await create({ frequency: 'daily' })).json.subscription;
    const paused = await h.api('PATCH', '/api/subscriptions/' + s.id, { user, body: { active: false } });
    assert.equal(paused.status, 200);
    assert.equal(paused.json.subscription.active, false);
    assert.equal(paused.json.subscription.next_run_at, null);
    const resumed = await h.api('PATCH', '/api/subscriptions/' + s.id, { user, body: { active: true } });
    assert.equal(resumed.status, 200);
    assert.equal(resumed.json.subscription.active, true);
    assert.ok(resumed.json.subscription.next_run_at);
    h.assertSafeError(
      await h.api('PATCH', '/api/subscriptions/' + s.id, { user, body: { active: 'yes' } }),
      400,
    );
    h.assertSafeError(await h.api('PATCH', '/api/subscriptions/' + s.id, { user, body: {} }), 400);
  });

  test('чужі підписки: користувач не бачить і не змінює; адміністратор лише призупиняє/відновлює', async () => {
    const s = (await create({ frequency: 'daily' })).json.subscription;
    assert.equal((await list(other)).subscriptions.length, 0);
    h.assertSafeError(
      await h.api('PATCH', '/api/subscriptions/' + s.id, { user: other, body: { active: false } }),
      404,
    );
    h.assertSafeError(
      await h.api('PATCH', '/api/subscriptions/' + s.id, { user: other, body: { send_at: '10:00' } }),
      404,
    );
    h.assertSafeError(await h.api('DELETE', '/api/subscriptions/' + s.id, { user: other }), 404);
    h.assertSafeError(await h.api('GET', `/api/subscriptions/${s.id}/logs`, { user: other }), 404);
    const forAdmin = (await list(admin)).subscriptions;
    assert.equal(forAdmin.length, 1);
    assert.equal(forAdmin[0].own, false);
    assert.equal(forAdmin[0].email, user.email);
    h.assertSafeError(
      await h.api('PATCH', '/api/subscriptions/' + s.id, { user: admin, body: { send_at: '10:00' } }),
      403,
    );
    assert.equal(
      (await h.api('PATCH', '/api/subscriptions/' + s.id, { user: admin, body: { active: false } })).status,
      200,
    );
    h.assertSafeError(await h.api('DELETE', '/api/subscriptions/' + s.id, { user: admin }), 404);
    const {
      rows: [db],
    } = await h.query('SELECT send_at,active FROM subscriptions WHERE id=$1', [s.id]);
    assert.deepEqual([db.send_at.trim(), db.active], ['09:00', false]);
  });

  test('видалення власної підписки разом з її журналом; чужі підписки й журнали цілі', async () => {
    const mine = (await create({ frequency: 'daily' })).json.subscription;
    const theirs = (await create({ frequency: 'daily' }, other)).json.subscription;
    await h.query(
      "INSERT INTO mail_logs(subscription_id,status,details) VALUES($1,'sent',''),($1,'error','550 user@sub.test unknown'),($2,'sent','')",
      [mine.id, theirs.id],
    );
    const logs = await h.api('GET', `/api/subscriptions/${mine.id}/logs`, { user });
    assert.equal(logs.status, 200);
    assert.equal(logs.json.logs.length, 2);
    const r = await h.api('DELETE', '/api/subscriptions/' + mine.id, { user });
    assert.equal(r.status, 200);
    assert.equal(r.json.deleted_mail_logs, 2);
    h.assertSafeError(await h.api('DELETE', '/api/subscriptions/' + mine.id, { user }), 404);
    const { rows } = await h.query('SELECT subscription_id FROM mail_logs');
    assert.deepEqual(
      rows.map(r => r.subscription_id),
      [theirs.id],
    );
    assert.equal(
      (await h.query('SELECT count(*)::int n FROM subscriptions WHERE id=$1', [theirs.id])).rows[0].n,
      1,
    );
  });

  test('архівний шаблон: підписка видима з позначкою, увімкнути чи змінити не можна, видалити можна', async () => {
    const s = (await create({ frequency: 'daily' })).json.subscription;
    assert.equal((await h.api('DELETE', '/api/templates/' + template.id, { user: admin })).status, 200);
    const [v] = (await list()).subscriptions;
    assert.equal(v.template_archived, true);
    assert.equal(v.active, false);
    assert.match(v.attention, /архів/);
    h.assertSafeError(
      await h.api('PATCH', '/api/subscriptions/' + s.id, { user, body: { active: true } }),
      409,
    );
    h.assertSafeError(
      await h.api('PATCH', '/api/subscriptions/' + s.id, { user, body: { send_at: '10:00' } }),
      409,
    );
    assert.equal((await h.api('DELETE', '/api/subscriptions/' + s.id, { user })).status, 200);
  });

  test('шаблон знято з публікації: статус підписки не змінюється, показується попередження, увімкнення заборонено', async () => {
    const s = (await create({ frequency: 'daily' })).json.subscription;
    const paused = (await create({ frequency: 'daily' })).json.subscription;
    await h.api('PATCH', '/api/subscriptions/' + paused.id, { user, body: { active: false } });
    await h.query('UPDATE templates SET is_published=false WHERE id=$1', [template.id]);
    const items = (await list()).subscriptions;
    const a = items.find(x => x.id === s.id),
      b = items.find(x => x.id === paused.id);
    assert.equal(a.active, true, 'активна лишається активною');
    assert.equal(b.active, false, 'призупинена лишається призупиненою');
    assert.match(a.attention, /не опублікований/);
    assert.equal(a.template_published, false);
    h.assertSafeError(
      await h.api('PATCH', '/api/subscriptions/' + paused.id, { user, body: { active: true } }),
      409,
    );
    h.assertSafeError(
      await h.api('PATCH', '/api/subscriptions/' + s.id, { user, body: { send_at: '10:00' } }),
      409,
    );
    assert.equal(
      (await h.api('PATCH', '/api/subscriptions/' + s.id, { user, body: { active: false } })).status,
      200,
      'призупинити можна',
    );
    await h.query('UPDATE templates SET is_published=true WHERE id=$1', [template.id]);
    assert.equal((await list()).subscriptions.find(x => x.id === paused.id).attention, null);
  });

  test('фільтр дат приховано після створення динамічної підписки: попередження, відновлення без зміни — 409', async () => {
    const s = (await create({ frequency: 'weekly', report_period: 'previous_week' })).json.subscription;
    await h.query(
      `UPDATE templates SET parameter_settings='{"fields":{"date_from":{"hidden":true}}}' WHERE id=$1`,
      [template.id],
    );
    let [v] = (await list()).subscriptions;
    assert.match(v.attention, /потребують уваги/);
    await h.api('PATCH', '/api/subscriptions/' + s.id, { user, body: { active: false } });
    const resume = await h.api('PATCH', '/api/subscriptions/' + s.id, { user, body: { active: true } });
    h.assertSafeError(resume, 409);
    assert.match(resume.json.error, /потребують уваги/);
    h.assertSafeError(
      await h.api('PATCH', '/api/subscriptions/' + s.id, { user, body: { report_period: 'previous_day' } }),
      400,
    );
    const fixed = await h.api('PATCH', '/api/subscriptions/' + s.id, {
      user,
      body: { report_period: 'fixed' },
    });
    assert.equal(fixed.status, 200, fixed.text);
    assert.equal(fixed.json.subscription.attention, null);
    assert.equal(
      (await h.api('PATCH', '/api/subscriptions/' + s.id, { user, body: { active: true } })).status,
      200,
    );
  });

  test('ліміт 20 підписок (разом із призупиненими) не обходиться паралельними запитами', async () => {
    const results = await Promise.all([...Array(26)].map(() => create({ frequency: 'daily' })));
    const codes = results.map(r => r.status);
    assert.equal(codes.filter(c => c === 201).length, 20, codes.join(','));
    assert.equal(codes.filter(c => c === 409).length, 6);
    for (const r of results.filter(r => r.status === 409)) {
      h.assertSafeError(r, 409);
      assert.match(r.json.error, /не більше 20/);
    }
    assert.equal(
      (await h.query('SELECT count(*)::int n FROM subscriptions WHERE user_id=$1', [user.id])).rows[0].n,
      20,
    );
    // Призупинені теж враховуються; після видалення однієї — можна створити нову.
    const [first] = (await list()).subscriptions;
    await h.api('PATCH', '/api/subscriptions/' + first.id, { user, body: { active: false } });
    h.assertSafeError(await create({ frequency: 'daily' }), 409);
    await h.api('DELETE', '/api/subscriptions/' + first.id, { user });
    assert.equal((await create({ frequency: 'daily' })).status, 201);
    assert.equal(
      (await create({ frequency: 'daily' }, other)).status,
      201,
      'ліміт — для кожного користувача окремо',
    );
    const l = await list();
    assert.equal(l.limit, 20);
    assert.equal(l.own_count, 20);
  });

  test('конкурентні редагування, призупинення й видалення однієї підписки — без збоїв сервера', async () => {
    const s = (await create({ frequency: 'daily' })).json.subscription;
    const ops = await Promise.all([
      h.api('PATCH', '/api/subscriptions/' + s.id, { user, body: { send_at: '10:00' } }),
      h.api('PATCH', '/api/subscriptions/' + s.id, { user, body: { active: false } }),
      h.api('PATCH', '/api/subscriptions/' + s.id, { user, body: { frequency: 'weekly', day_of_week: 3 } }),
      h.api('PATCH', '/api/subscriptions/' + s.id, { user, body: { active: true } }),
    ]);
    for (const r of ops) assert.equal(r.status, 200, r.text);
    const {
      rows: [db],
    } = await h.query('SELECT frequency,send_at,day_of_week FROM subscriptions WHERE id=$1', [s.id]);
    assert.equal(db.frequency, 'weekly');
    assert.equal(db.send_at.trim(), '10:00', 'зміни не губляться: рядок блокується');
    const race = await Promise.all([
      h.api('DELETE', '/api/subscriptions/' + s.id, { user }),
      h.api('PATCH', '/api/subscriptions/' + s.id, { user, body: { active: false } }),
      h.api('PATCH', '/api/subscriptions/' + s.id, { user, body: { send_at: '11:00' } }),
    ]);
    for (const r of race) assert.ok([200, 404].includes(r.status), r.text);
    assert.equal(race[0].status, 200);
    assert.equal((await h.query('SELECT count(*)::int n FROM subscriptions')).rows[0].n, 0);
  });

  test('стан останнього надсилання та історія доступні власнику', async () => {
    const s = (await create({ frequency: 'daily' })).json.subscription;
    await h.query(
      "INSERT INTO mail_logs(subscription_id,status,details,created_at) VALUES($1,'sent','',now()-interval '1 day'),($1,'retry','Тимчасовий збій SMTP',now())",
      [s.id],
    );
    const [v] = (await list()).subscriptions;
    assert.equal(v.last_status, 'retry');
    assert.ok(v.last_run_at);
    const logs = (await h.api('GET', `/api/subscriptions/${s.id}/logs`, { user })).json.logs;
    assert.deepEqual(
      logs.map(l => l.status),
      ['retry', 'sent'],
    );
    h.assertSafeError(await h.api('GET', '/api/subscriptions/abc/logs', { user }), 400);
    h.assertSafeError(await h.api('GET', '/api/subscriptions', {}), 401);
  });
});
