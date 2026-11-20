// Видалення облікового запису без каскадного видалення чужих даних (P2-C.1). Лише тестова БД.
// Шаблони, якими користуються інші, архівуються з owner_id = NULL, чужі підписки призупиняються, історія інших
// зберігається; приватні чернетки та власна історія видаленого користувача видаляються.
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHarness, PASSWORD } from './support/harness.js';

const h = await createHarness();
const { runScheduledMail } = h.skip ? {} : await import('../src/scheduler.js');
const { applySchema } = await import('../src/schema.js');
const sleep = ms => new Promise(r => setTimeout(r, ms));

describe('Видалення облікового запису', { skip: h.skip }, () => {
  let admin,
    owner,
    reader,
    pub,
    draft,
    n = 0;
  before(() => h.start());
  after(() => h.stop());
  beforeEach(async () => {
    await h.resetDb();
    admin = await h.createUser(`admin${n}@t.test`, { role: 'admin' });
    owner = await h.createUser(`owner${n}@t.test`);
    reader = await h.createUser(`reader${n++}@t.test`);
    pub = (
      await h.api('POST', '/api/templates', {
        user: owner,
        body: { name: 'Спільний шаблон', blocks: [{ type: 'text', content: 'Для {{manager_name}}' }] },
      })
    ).json.template;
    await h.api('PUT', `/api/templates/${pub.id}`, { user: admin, body: { is_published: true } });
    draft = (
      await h.api('POST', '/api/templates', {
        user: owner,
        body: { name: 'Приватна чернетка', blocks: [{ type: 'text', content: 'Особисті нотатки' }] },
      })
    ).json.template;
  });
  const del = (user, password = PASSWORD) => h.api('DELETE', '/api/me', { user, body: { password } });
  const tpl = async id =>
    (await h.query('SELECT owner_id,deleted_at,is_published FROM templates WHERE id=$1', [id])).rows[0];
  const subscribe = async (user, id = pub.id) => {
    const r = await h.api('POST', '/api/subscriptions', {
      user,
      body: {
        template_id: id,
        frequency: 'daily',
        send_at: '09:00',
        parameters: { manager_name: 'Іваненко' },
      },
    });
    assert.equal(r.status, 201, r.text);
    return r.json.subscription;
  };
  const report = (user, id) =>
    h.query(
      'INSERT INTO reports(user_id,template_id,filename,parameters) VALUES($1,$2,\'r.pdf\',\'{"manager_name":"Особисте"}\')',
      [user.id, id],
    );

  test('опублікований шаблон із підписками й історією інших: архів з owner_id = NULL, підписки призупинено, історія з назвою', async () => {
    const s = await subscribe(reader);
    await report(reader, pub.id);
    await h.query("INSERT INTO mail_logs(subscription_id,status,details) VALUES($1,'sent','')", [s.id]);
    const r = await del(owner);
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.json, {
      ok: true,
      archived_templates: 1,
      deleted_templates: 1,
      paused_subscriptions: 1,
      deleted_reports: 0,
      deleted_mail_logs: 0,
    });
    const t = await tpl(pub.id);
    assert.equal(t.owner_id, null);
    assert.ok(t.deleted_at);
    assert.equal(t.is_published, false);
    assert.deepEqual((await h.query('SELECT id,active FROM subscriptions')).rows, [
      { id: s.id, active: false },
    ]);
    assert.equal(
      (await h.query('SELECT subscription_id FROM mail_logs')).rows[0].subscription_id,
      s.id,
      "журнал розсилки зберіг зв'язок",
    );
    const hist = (await h.api('GET', '/api/reports', { user: reader })).json.reports;
    assert.deepEqual(
      hist.map(x => [x.template_name, x.template_archived]),
      [['Спільний шаблон', true]],
    );
    const subs = (await h.api('GET', '/api/subscriptions', { user: reader })).json.subscriptions;
    assert.equal(subs[0].template_archived, true);
    assert.equal(subs[0].active, false);
    assert.deepEqual(
      (await h.api('GET', '/api/templates', { user: reader })).json.templates,
      [],
      'не в каталозі',
    );
    assert.deepEqual(
      (await h.api('GET', '/api/templates', { user: admin })).json.templates,
      [],
      'і не в звичайному каталозі адміністратора',
    );
    const list = (await h.api('GET', '/api/admin/templates', { user: admin })).json.templates;
    assert.deepEqual(
      list.map(x => [x.name, x.owner_email, x.owner_id, !!x.deleted_at, x.subscriptions, x.reports]),
      [['Спільний шаблон', null, null, true, 1, 1]],
      'адміністратор бачить архівний шаблон без власника',
    );
    assert.equal(
      (await h.api('GET', `/api/templates/${pub.id}`, { user: admin })).json.template.owner_email,
      null,
    );
    assert.equal((await h.api('GET', `/api/templates/${pub.id}/usage`, { user: admin })).status, 200);
    h.assertSafeError(
      await h.api('PATCH', `/api/subscriptions/${s.id}`, { user: reader, body: { active: true } }),
      409,
    );
  });

  test('приватні чернетки видаляються; чернетка з історією або підписками інших — архівується', async () => {
    // Чернетка, з якої колись генерував звіт інший користувач (шаблон тоді був опублікований), і чернетка з призупиненою чужою підпискою.
    const used = (
      await h.api('POST', '/api/templates', {
        user: owner,
        body: { name: 'Колись опублікована', blocks: [{ type: 'text', content: 'x' }] },
      })
    ).json.template;
    await report(reader, used.id);
    const hidden = (
      await h.api('POST', '/api/templates', {
        user: owner,
        body: { name: 'Прихована з підпискою', blocks: [{ type: 'text', content: 'x' }] },
      })
    ).json.template;
    await h.api('PUT', `/api/templates/${hidden.id}`, { user: admin, body: { is_published: true } });
    const s = await subscribe(reader, hidden.id);
    await h.api('PUT', `/api/templates/${hidden.id}`, { user: admin, body: { is_published: false } });
    const r = await del(owner);
    assert.equal(r.status, 200);
    assert.equal(r.json.deleted_templates, 1);
    assert.equal(r.json.archived_templates, 3);
    assert.equal(await tpl(draft.id), undefined, 'приватна чернетка видалена фізично');
    for (const id of [pub.id, used.id, hidden.id]) {
      const t = await tpl(id);
      assert.equal(t.owner_id, null);
      assert.ok(t.deleted_at);
    }
    assert.equal(
      (await h.query('SELECT active FROM subscriptions WHERE id=$1', [s.id])).rows[0].active,
      false,
    );
    assert.equal(
      (await h.query('SELECT count(*)::int n FROM templates WHERE name=$1', ['Приватна чернетка'])).rows[0].n,
      0,
      'адміністратор не бачить приватних чернеток видаленого користувача',
    );
  });

  test('власна історія й підписки видаленого користувача видаляються; історія інших не змінюється', async () => {
    await subscribe(owner);
    await subscribe(reader);
    await report(owner, pub.id);
    await report(owner, draft.id);
    await report(reader, pub.id);
    const r = await del(owner);
    assert.equal(r.json.deleted_reports, 2);
    assert.deepEqual((await h.query('SELECT user_id FROM reports')).rows, [{ user_id: reader.id }]);
    assert.equal(
      (await h.query('SELECT count(*)::int n FROM reports WHERE user_id IS NULL')).rows[0].n,
      0,
      'знеособлених записів власника не лишилося',
    );
    assert.deepEqual((await h.query('SELECT user_id FROM subscriptions')).rows, [{ user_id: reader.id }]);
  });

  test('користувач без шаблонів: обліковий запис видаляється без побічних змін', async () => {
    await subscribe(reader);
    const before = (await h.query('SELECT id,owner_id,deleted_at FROM templates ORDER BY id')).rows;
    const r = await del(reader);
    assert.deepEqual(r.json, {
      ok: true,
      archived_templates: 0,
      deleted_templates: 0,
      paused_subscriptions: 0,
      deleted_reports: 0,
      deleted_mail_logs: 0,
    });
    assert.deepEqual(
      (await h.query('SELECT id,owner_id,deleted_at FROM templates ORDER BY id')).rows,
      before,
    );
    assert.equal((await h.query('SELECT count(*)::int n FROM subscriptions')).rows[0].n, 0);
  });

  test('видалення адміністратора: його шаблони обробляються так само; останній адміністратор — 409 і повний відкат (атомарність)', async () => {
    const a2 = await h.createUser('admin-second@t.test', { role: 'admin' });
    const at = (
      await h.api('POST', '/api/templates', {
        user: a2,
        body: { name: 'Шаблон адміна 2', blocks: [{ type: 'text', content: 'x' }], is_published: true },
      })
    ).json.template;
    await subscribe(reader, at.id);
    const r = await del(a2);
    assert.equal(r.status, 200);
    assert.equal(r.json.archived_templates, 1);
    assert.equal((await tpl(at.id)).owner_id, null);
    // Останній активний адміністратор: усі кроки (архів, видалення історії, чернеток) мають відкотитися.
    const aDraft = (
      await h.api('POST', '/api/templates', {
        user: admin,
        body: { name: 'Чернетка адміна', blocks: [{ type: 'text', content: 'x' }] },
      })
    ).json.template;
    const adminPub = (
      await h.api('POST', '/api/templates', {
        user: admin,
        body: { name: 'Публічний адміна', blocks: [{ type: 'text', content: 'x' }], is_published: true },
      })
    ).json.template;
    await report(admin, adminPub.id);
    await subscribe(reader, adminPub.id);
    const snapshot = async () =>
      JSON.stringify([
        (await h.query('SELECT id,owner_id,deleted_at,is_published FROM templates ORDER BY id')).rows,
        (await h.query('SELECT id,active FROM subscriptions ORDER BY id')).rows,
        (await h.query('SELECT id FROM reports ORDER BY id')).rows,
        (await h.query('SELECT id FROM users ORDER BY id')).rows,
        (await h.query('SELECT id,subscription_id,details FROM mail_logs ORDER BY id')).rows,
      ]);
    const before = await snapshot();
    const last = await del(admin);
    h.assertSafeError(last, 409);
    assert.equal(await snapshot(), before, 'жодних часткових змін');
    assert.ok(await tpl(aDraft.id));
  });

  test('шаблон уже без власника: користувачі не можуть його редагувати, відновлювати чи видаляти; адміністратор — переглядає й відновлює', async () => {
    await subscribe(reader);
    await del(owner);
    for (const [m, p, body] of [
      ['PUT', `/api/templates/${pub.id}`, { name: 'Злам' }],
      ['PUT', `/api/templates/${pub.id}/content`, { content_html: '<p>x</p>' }],
      ['DELETE', `/api/templates/${pub.id}`],
      ['GET', `/api/templates/${pub.id}`],
      ['GET', `/api/templates/${pub.id}/usage`],
      ['GET', `/api/templates/${pub.id}/parameters`],
      ['POST', `/api/templates/${pub.id}/preview`, { parameters: {} }],
    ])
      h.assertSafeError(await h.api(m, p, { user: reader, body }), 404);
    h.assertSafeError(await h.api('POST', `/api/templates/${pub.id}/restore`, { user: reader }), 403);
    h.assertSafeError(
      await h.api('PUT', `/api/templates/${pub.id}/parameters`, { user: reader, body: { fields: {} } }),
      403,
    );
    const r = await h.api('POST', `/api/templates/${pub.id}/restore`, { user: admin });
    assert.equal(r.status, 200);
    assert.equal(r.json.template.owner_id, null);
    assert.equal(r.json.template.is_published, false);
    assert.equal(
      (
        await h.api('PUT', `/api/templates/${pub.id}`, {
          user: admin,
          body: { name: 'Спільний шаблон (без власника)' },
        })
      ).status,
      200,
      'адміністратор керує шаблоном без власника',
    );
    assert.equal(
      (await h.api('PUT', `/api/templates/${pub.id}`, { user: reader, body: { name: 'Злам' } })).status,
      404,
    );
    // Повторне видалення іншого облікового запису не зачіпає шаблон без власника.
    const other = await h.createUser('other@t.test');
    assert.equal((await del(other)).status, 200);
    assert.equal((await tpl(pub.id)).owner_id, null);
  });

  test('паралельно: підписка під час архівування чекає й не створює активної підписки на архівний шаблон', async () => {
    const c = await h.pool.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT id FROM templates WHERE id=$1 FOR UPDATE', [pub.id]);
      await c.query('UPDATE templates SET deleted_at=now(),is_published=false WHERE id=$1', [pub.id]);
      const pending = h.api('POST', '/api/subscriptions', {
        user: reader,
        body: { template_id: pub.id, frequency: 'daily', send_at: '09:00', parameters: {} },
      });
      let settled = false;
      pending.then(() => {
        settled = true;
      });
      await sleep(400);
      assert.equal(settled, false, 'запит підписки чекає на блокування рядка шаблону');
      await c.query('COMMIT');
      const r = await pending;
      h.assertSafeError(r, 409);
    } finally {
      c.release();
    }
    assert.equal((await h.query('SELECT count(*)::int n FROM subscriptions')).rows[0].n, 0);
  });

  test('паралельно: планувальник і генерація після видалення власника; сеанс видаленого користувача недійсний', async () => {
    await subscribe(reader);
    const sent = [];
    const transport = {
      sendMail: async m => {
        sent.push(m);
        return {};
      },
    };
    await del(owner);
    await runScheduledMail({
      transport,
      renderPdf: async () => Buffer.from('%PDF'),
      now: { date: '2026-11-17', time: '09:00', weekday: 'Tue' },
    });
    assert.equal(sent.length, 0);
    assert.equal((await h.query('SELECT count(*)::int n FROM mail_logs')).rows[0].n, 0);
    h.assertSafeError(
      await h.api('POST', `/api/templates/${pub.id}/pdf`, { user: reader, body: { parameters: {} } }),
      404,
    );
    h.assertSafeError(await h.api('GET', '/api/me', { user: owner }), 401);
    h.assertSafeError(
      await h.api('POST', '/api/templates', { user: owner, body: { name: 'x', blocks: [] } }),
      401,
    );
  });

  test('невірний пароль: нічого не змінюється', async () => {
    await subscribe(reader);
    h.assertSafeError(await del(owner, 'wrong-password-1'), 403);
    assert.ok(await tpl(draft.id));
    assert.equal((await tpl(pub.id)).deleted_at, null);
    assert.equal((await h.query('SELECT active FROM subscriptions')).rows[0].active, true);
  });

  test('міграція 004 ідемпотентна; без неї видалення облікового запису заборонене (503), каскаду немає', async () => {
    const mig = await readFile(
      new URL('../sql/migrations/004_template_owner_nullable.sql', import.meta.url),
      'utf8',
    );
    await h.query(mig);
    await h.query(mig);
    const fk = async () =>
      (
        await h.query(
          "SELECT c.confdeltype, a.attnotnull FROM pg_constraint c JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=ANY(c.conkey) WHERE c.conrelid='templates'::regclass AND c.contype='f' AND a.attname='owner_id'",
        )
      ).rows;
    assert.deepEqual(await fk(), [{ confdeltype: 'n', attnotnull: false }]);
    // Стан до міграції (лише тестова БД): NOT NULL і ON DELETE CASCADE.
    await h.query('ALTER TABLE templates DROP CONSTRAINT templates_owner_id_fkey');
    await h.query('ALTER TABLE templates ALTER COLUMN owner_id SET NOT NULL');
    await h.query(
      'ALTER TABLE templates ADD CONSTRAINT templates_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE',
    );
    try {
      await subscribe(reader);
      const r = await del(owner);
      h.assertSafeError(r, 503);
      assert.match(r.json.error, /міграції/);
      assert.ok(await tpl(pub.id));
      assert.ok(await tpl(draft.id));
      assert.equal(
        (await h.query('SELECT count(*)::int n FROM subscriptions')).rows[0].n,
        1,
        'чужа підписка ціла',
      );
    } finally {
      await applySchema(h.pool);
    }
    assert.deepEqual(await fk(), [{ confdeltype: 'n', attnotnull: false }]);
    assert.equal((await del(owner)).status, 200);
  });

  // ---- P2-C.2: журнали розсилок ----
  const smtpReject = {
    sendMail: async m => {
      throw new Error(
        `Can't send mail - all recipients were rejected: 550 5.1.1 <${m.to}>: Recipient address rejected`,
      );
    },
  };
  const okTransport = { sendMail: async () => ({}) };
  const tick = async (transport, date) =>
    runScheduledMail({
      transport,
      renderPdf: async () => Buffer.from('%PDF'),
      now: { date, time: '09:00', weekday: 'Tue' },
    });
  const logs = async () =>
    (
      await h.query(
        'SELECT l.id,l.subscription_id,l.status,l.details,s.user_id FROM mail_logs l LEFT JOIN subscriptions s ON s.id=l.subscription_id ORDER BY l.id',
      )
    ).rows;

  test('журнали власних підписок видаляються (з email у тексті помилки); журнали, підписки й історія інших — цілі', async () => {
    // Власник підписаний на шаблон адміністратора; читач — на шаблон власника (стане архівним) і на шаблон адміністратора.
    const adminTpl = (
      await h.api('POST', '/api/templates', {
        user: admin,
        body: { name: 'Шаблон адміністратора', blocks: [{ type: 'text', content: 'x' }], is_published: true },
      })
    ).json.template;
    const ownSub = await subscribe(owner, adminTpl.id);
    const readerOnOwner = await subscribe(reader),
      readerOnAdmin = await subscribe(reader, adminTpl.id);
    await tick(okTransport, '2026-11-16');
    await tick(smtpReject, '2026-11-17');
    await report(reader, pub.id);
    const before = await logs();
    assert.equal(before.filter(l => l.subscription_id === ownSub.id).length, 2);
    assert.ok(
      before.some(l => l.details.includes(owner.email)),
      'відтворено: у журналі є email власника',
    );
    const othersBefore = before.filter(l => l.subscription_id !== ownSub.id);
    assert.equal(othersBefore.length, 4);
    const r = await del(owner);
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.deleted_mail_logs, 2);
    const after = await logs();
    assert.deepEqual(after, othersBefore, "журнали інших користувачів не змінилися (зв'язок, статус, текст)");
    assert.equal(
      after.filter(l => l.subscription_id === null).length,
      0,
      'немає записів журналу без підписки',
    );
    assert.ok(
      !after.some(l => l.details.includes(owner.email)),
      'email видаленого користувача в журналі не лишився',
    );
    assert.deepEqual(
      (await h.query('SELECT id,active FROM subscriptions ORDER BY id')).rows,
      [
        { id: readerOnOwner.id, active: false },
        { id: readerOnAdmin.id, active: true },
      ].sort((a, b) => (a.id < b.id ? -1 : 1)),
      'чужі підписки збережено (на архівний шаблон — призупинено)',
    );
    assert.deepEqual(
      (await h.api('GET', '/api/reports', { user: reader })).json.reports.map(x => x.template_name),
      ['Спільний шаблон'],
      'історію читача збережено',
    );
    const adminLogs = (await h.api('GET', '/api/admin/mail-logs', { user: admin })).json.logs;
    assert.equal(adminLogs.length, 4);
    assert.ok(
      !JSON.stringify(adminLogs).includes(owner.email),
      'журнал в адмін-панелі без даних видаленого користувача',
    );
  });

  test('паралельно: запис журналу планувальником під час видалення чекає й не створює запису без підписки', async () => {
    const ownSub = await subscribe(owner);
    const { deleteAccountData } = await import('../src/account.js');
    const c = await h.pool.connect();
    let pending;
    try {
      await c.query('BEGIN');
      await deleteAccountData(c, owner.id);
      // Так планувальник записує результат розсилки: INSERT із посиланням на (уже видалену в транзакції) підписку.
      pending = h
        .query("INSERT INTO mail_logs(subscription_id,status,details) VALUES($1,'error','550 <'||$2||'>')", [
          ownSub.id,
          owner.email,
        ])
        .then(
          () => 'inserted',
          e => e.code,
        );
      let settled = false;
      pending.then(() => {
        settled = true;
      });
      await sleep(400);
      assert.equal(settled, false, 'запис журналу чекає на блокування підписки');
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    assert.equal(await pending, '23503', 'після видалення підписки запис відхилено зовнішнім ключем');
    assert.equal((await h.query('SELECT count(*)::int n FROM mail_logs')).rows[0].n, 0);
  });

  test('невдале видалення (останній адміністратор) не змінює журналів', async () => {
    const adminTpl = (
      await h.api('POST', '/api/templates', {
        user: admin,
        body: { name: 'Ще шаблон', blocks: [{ type: 'text', content: 'x' }], is_published: true },
      })
    ).json.template;
    await h.query(
      "INSERT INTO subscriptions(user_id,template_id,frequency,send_at) VALUES($1,$2,'daily','09:00')",
      [admin.id, adminTpl.id],
    );
    await tick(smtpReject, '2026-11-17');
    const before = await logs();
    assert.ok(before.length > 0);
    h.assertSafeError(await del(admin), 409);
    assert.deepEqual(await logs(), before);
  });
});
