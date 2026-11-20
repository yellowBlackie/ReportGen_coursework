// Керування шаблонами (P2-C): список адміністратора, редагування, публікація, архівування й відновлення,
// редагування HTML і заміна файлу імпортованих шаблонів, права доступу. Лише тестова БД.
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHarness, chromeAvailable } from './support/harness.js';
import { inspectPdf } from './support/pdfInspect.js';
import { buildDocx } from './support/docx.js';

const h = await createHarness();
const { runScheduledMail } = h.skip ? {} : await import('../src/scheduler.js');
const { applySchema } = await import('../src/schema.js');
const { resetArchiveCache } = await import('../src/archive.js');
const noChrome = chromeAvailable() ? false : 'Chrome недоступний';
const HTML =
  '<h2>Акт №{{act_no}}</h2><p>Керівник: {{manager_name}}</p><p>Разом: {{grand_total}}</p>{{#each rows}}<p>{{document_no}}</p>{{/each}}';

describe('Керування шаблонами адміністратором', { skip: h.skip }, () => {
  let admin,
    user,
    other,
    tpl,
    builder,
    n = 0;
  before(() => h.start());
  after(() => h.stop());
  beforeEach(async () => {
    await h.resetDb();
    resetArchiveCache();
    admin = await h.createUser(`admin${n}@t.test`, { role: 'admin' });
    user = await h.createUser(`user${n}@t.test`);
    other = await h.createUser(`other${n++}@t.test`);
    await h.query(
      "INSERT INTO sales(document_no,customer,department,amount,sold_at) VALUES('SF-1','ТОВ Весна','Опт',100.5,'2026-10-05')",
    );
    const f = new FormData();
    f.append('name', 'Акт');
    f.append('file', new Blob([HTML]), 'act.html');
    tpl = (await h.api('POST', '/api/templates/upload', { user: admin, body: f })).json.template;
    await h.api('PUT', `/api/templates/${tpl.id}`, {
      user: admin,
      body: { is_published: true, description: 'Акт звірки з клієнтом' },
    });
    builder = (
      await h.api('POST', '/api/templates', {
        user,
        body: {
          name: 'Чернетка користувача',
          blocks: [
            { type: 'text', content: 'Для {{manager_name}}' },
            { type: 'table', columns: [{ key: 'document_no', label: 'Документ' }] },
          ],
        },
      })
    ).json.template;
  });
  const list = (as = admin) => h.api('GET', '/api/admin/templates', { user: as });
  const catalog = async (as = user) =>
    (await h.api('GET', '/api/templates', { user: as })).json.templates.map(t => t.name).sort();
  const subscribe = async (as, parameters = {}) =>
    (
      await h.api('POST', '/api/subscriptions', {
        user: as,
        body: { template_id: tpl.id, frequency: 'daily', send_at: '09:00', parameters },
      })
    ).json.subscription;
  const PARAMS = { act_no: '5', manager_name: 'Іваненко' };

  test('список для адміністратора: назва, опис, власник, тип, теги, статус, дати, використання; користувачу — 403', async () => {
    await subscribe(user, PARAMS);
    const r = await list();
    assert.equal(r.status, 200);
    assert.equal(r.json.archive_supported, true);
    const a = r.json.templates.find(t => t.id === tpl.id),
      b = r.json.templates.find(t => t.id === builder.id);
    assert.deepEqual(
      {
        name: a.name,
        description: a.description,
        owner: a.owner_email,
        type: a.source_type,
        pub: a.is_published,
        deleted: a.deleted_at,
        subs: a.subscriptions,
        active: a.active_subscriptions,
        reports: a.reports,
      },
      {
        name: 'Акт',
        description: 'Акт звірки з клієнтом',
        owner: admin.email,
        type: 'html',
        pub: true,
        deleted: null,
        subs: 1,
        active: 1,
        reports: 0,
      },
    );
    assert.deepEqual(a.variables, ['act_no', 'manager_name', 'grand_total', 'document_no']);
    assert.ok(a.created_at && a.updated_at);
    assert.equal(b.owner_email, user.email, 'адміністратор бачить чернетки користувачів');
    h.assertSafeError(await list(user), 403);
    h.assertSafeError(await h.api('GET', '/api/admin/templates', {}), 401);
  });

  test('редагування назви й опису; користувач не редагує чужі та не публікує; власник редагує свій шаблон конструктора', async () => {
    const r = await h.api('PUT', `/api/templates/${tpl.id}`, {
      user: admin,
      body: { name: 'Акт звірки', description: 'Новий опис' },
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.template.name, 'Акт звірки');
    assert.equal(r.json.template.content_html.length > 0, true);
    h.assertSafeError(await h.api('PUT', `/api/templates/${tpl.id}`, { user, body: { name: 'Злам' } }), 403);
    h.assertSafeError(
      await h.api('PUT', `/api/templates/${builder.id}`, { user: other, body: { name: 'Злам' } }),
      404,
      'чужа чернетка не видна',
    );
    const own = await h.api('PUT', `/api/templates/${builder.id}`, {
      user,
      body: {
        name: 'Мій звіт',
        is_published: true,
        blocks: [{ type: 'heading', content: 'Заголовок {{period}}' }],
      },
    });
    assert.equal(own.status, 200);
    assert.equal(own.json.template.is_published, false, 'користувач не може опублікувати');
    assert.deepEqual(own.json.template.variables, ['period']);
  });

  test("публікація й приховування: шаблон з'являється та зникає з каталогу користувача", async () => {
    assert.deepEqual(await catalog(other), ['Акт']);
    await h.api('PUT', `/api/templates/${tpl.id}`, { user: admin, body: { is_published: false } });
    assert.deepEqual(await catalog(other), []);
    await h.api('PUT', `/api/templates/${builder.id}`, { user: admin, body: { is_published: true } });
    assert.deepEqual(await catalog(other), ['Чернетка користувача']);
    const ignored = await h.api('PUT', `/api/templates/${tpl.id}`, {
      user: admin,
      body: { is_published: 'так' },
    });
    assert.equal(ignored.status, 200);
    assert.equal(ignored.json.template.is_published, false, 'не-булеве значення ігнорується');
  });

  test(
    'видалення = архів: шаблон зникає, підписки всіх користувачів призупинені й не видалені, історія збережена з назвою',
    { skip: noChrome },
    async () => {
      const s1 = await subscribe(user, PARAMS),
        s2 = await subscribe(other, PARAMS);
      assert.equal(
        (await h.api('POST', `/api/templates/${tpl.id}/pdf`, { user, body: { parameters: PARAMS } })).status,
        200,
      );
      await runScheduledMail({
        transport: { sendMail: async () => ({}) },
        renderPdf: async () => Buffer.from('%PDF'),
        now: { date: '2026-11-17', time: '09:00', weekday: 'Tue' },
      });
      const logsBefore = (await h.query('SELECT count(*)::int n FROM mail_logs')).rows[0].n;
      const usage = await h.api('GET', `/api/templates/${tpl.id}/usage`, { user: admin });
      assert.deepEqual(usage.json.usage, {
        subscriptions: 2,
        active_subscriptions: 2,
        subscribers: 2,
        reports: 1,
      });
      const d = await h.api('DELETE', `/api/templates/${tpl.id}`, { user: admin });
      assert.equal(d.status, 200, d.text);
      assert.deepEqual(d.json, { ok: true, archived: true, paused_subscriptions: 2 });
      const row = (
        await h.query('SELECT deleted_at,deleted_by,is_published FROM templates WHERE id=$1', [tpl.id])
      ).rows[0];
      assert.ok(row.deleted_at);
      assert.equal(row.deleted_by, admin.id);
      assert.equal(row.is_published, false);
      assert.deepEqual(
        (await h.query('SELECT id,active FROM subscriptions ORDER BY created_at')).rows,
        [
          { id: s1.id, active: false },
          { id: s2.id, active: false },
        ],
        'підписки збережено, але призупинено',
      );
      assert.equal(
        (await h.query('SELECT count(*)::int n FROM mail_logs')).rows[0].n,
        logsBefore,
        'журнал розсилки збережено',
      );
      const hist = (await h.api('GET', '/api/reports', { user })).json.reports;
      assert.equal(hist.length, 1);
      assert.equal(hist[0].template_name, 'Акт');
      assert.equal(hist[0].template_archived, true);
      const subs = (await h.api('GET', '/api/subscriptions', { user })).json.subscriptions;
      assert.equal(subs[0].template_archived, true);
      assert.deepEqual(await catalog(), ['Чернетка користувача']);
      for (const [m, p] of [
        ['GET', `/api/templates/${tpl.id}`],
        ['POST', `/api/templates/${tpl.id}/preview`],
        ['POST', `/api/templates/${tpl.id}/pdf`],
        ['GET', `/api/templates/${tpl.id}/parameters`],
      ])
        h.assertSafeError(
          await h.api(m, p, { user, body: m === 'POST' ? { parameters: PARAMS } : undefined }),
          404,
        );
      h.assertSafeError(
        await h.api('POST', `/api/templates/${tpl.id}/preview`, {
          user: admin,
          body: { parameters: PARAMS },
        }),
        404,
        'генерація з архіву неможлива',
      );
      assert.equal(
        (await h.api('GET', `/api/templates/${tpl.id}`, { user: admin })).status,
        200,
        'адміністратор може переглянути архівний шаблон',
      );
      h.assertSafeError(
        await h.api('PATCH', `/api/subscriptions/${s1.id}`, { user, body: { active: true } }),
        409,
      );
      h.assertSafeError(
        await h.api('DELETE', `/api/templates/${tpl.id}`, { user: admin }),
        404,
        'повторне видалення',
      );
      h.assertSafeError(
        await h.api('PUT', `/api/templates/${tpl.id}`, { user: admin, body: { is_published: true } }),
        404,
        'архівний шаблон не публікується',
      );
      const sent = [];
      await runScheduledMail({
        transport: {
          sendMail: async m => {
            sent.push(m);
            return {};
          },
        },
        renderPdf: async () => Buffer.from('%PDF'),
        now: { date: '2026-11-18', time: '09:00', weekday: 'Wed' },
      });
      assert.equal(sent.length, 0, 'розсилка за архівним шаблоном не виконується');
    },
  );

  test('відновлення: лише адміністратор; шаблон — чернетка; підписки лишаються призупиненими до дії користувача', async () => {
    const s = await subscribe(user, PARAMS);
    await h.api('DELETE', `/api/templates/${tpl.id}`, { user: admin });
    h.assertSafeError(await h.api('POST', `/api/templates/${tpl.id}/restore`, { user }), 403);
    const r = await h.api('POST', `/api/templates/${tpl.id}/restore`, { user: admin });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.template.deleted_at, null);
    assert.equal(r.json.template.is_published, false);
    assert.equal(r.json.usage.active_subscriptions, 0);
    assert.equal(
      (await h.query('SELECT active FROM subscriptions WHERE id=$1', [s.id])).rows[0].active,
      false,
      'розсилка не відновлюється автоматично',
    );
    h.assertSafeError(await h.api('POST', `/api/templates/${tpl.id}/restore`, { user: admin }), 409);
    await h.api('PUT', `/api/templates/${tpl.id}`, { user: admin, body: { is_published: true } });
    const on = await h.api('PATCH', `/api/subscriptions/${s.id}`, { user, body: { active: true } });
    assert.equal(on.status, 200);
    assert.equal(on.json.subscription.active, true, 'користувач вмикає підписку самостійно');
  });

  test('права на видалення: власник — лише свої неопубліковані; чужі шаблони недоступні', async () => {
    h.assertSafeError(await h.api('DELETE', `/api/templates/${builder.id}`, { user: other }), 404);
    h.assertSafeError(
      await h.api('DELETE', `/api/templates/${tpl.id}`, { user }),
      403,
      'чужий опублікований',
    );
    await h.api('PUT', `/api/templates/${builder.id}`, { user: admin, body: { is_published: true } });
    const d = await h.api('DELETE', `/api/templates/${builder.id}`, { user });
    h.assertSafeError(d, 403);
    assert.match(d.json.error, /лише адміністратор/);
    await h.api('PUT', `/api/templates/${builder.id}`, { user: admin, body: { is_published: false } });
    const ok = await h.api('DELETE', `/api/templates/${builder.id}`, { user });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.paused_subscriptions, 0);
    h.assertSafeError(await h.api('GET', `/api/templates/${builder.id}/usage`, { user: other }), 404);
    assert.equal(
      (await h.query('SELECT count(*)::int n FROM templates')).rows[0].n,
      2,
      'фізично нічого не видалено',
    );
  });

  test('редагування HTML імпортованого шаблону: очищення, перерахунок тегів, налаштування лише для тегів, що лишилися', async () => {
    await h.api('PUT', `/api/templates/${tpl.id}/parameters`, {
      user: admin,
      body: {
        fields: {
          act_no: { label: 'Номер', type: 'number', required: true },
          manager_name: { label: 'Керівник', required: true },
        },
      },
    });
    const r = await h.api('PUT', `/api/templates/${tpl.id}/content`, {
      user: admin,
      body: {
        content_html:
          '<h2 onclick="x()">Акт №{{act_no}}</h2><script>alert(1)</script><p>Регіон: {{region}}</p><img src="http://evil.example/x.png">',
      },
    });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.template.content_html, '<h2>Акт №{{act_no}}</h2><p>Регіон: {{region}}</p>');
    assert.deepEqual(r.json.template.variables, ['act_no', 'region']);
    assert.deepEqual(r.json.template.parameter_settings, {
      version: 1,
      fields: { act_no: { label: 'Номер', type: 'number', required: true } },
    });
    const f = (await h.api('GET', `/api/templates/${tpl.id}/parameters`, { user })).json.fields;
    assert.deepEqual(
      f.map(x => [x.key, x.label, x.type, x.required]),
      [
        ['act_no', 'Номер', 'number', true],
        ['region', 'region', 'text', false],
      ],
      'новий тег — типові налаштування',
    );
    assert.equal(r.json.template.is_published, true, 'публікацію збережено');
    // Великий HTML (вбудовані зображення) — понад загальний ліміт JSON 300 КБ, але в межах 5 МБ.
    const big = '<p>{{act_no}}</p><p>' + 'Текст '.repeat(100000) + '</p>';
    assert.equal(
      (await h.api('PUT', `/api/templates/${tpl.id}/content`, { user: admin, body: { content_html: big } }))
        .status,
      200,
    );
    // P2-E.1: збереження шаблону — ліміт тіла 1 МБ (понад — 413).
    h.assertSafeError(
      await h.api('PUT', `/api/templates/${tpl.id}`, {
        user: admin,
        body: { description: 'x'.repeat(1100 * 1024) },
      }),
      413,
      'збереження шаблону — ліміт 1 МБ',
    );
    for (const body of [{ content_html: 42 }, { content_html: '<script>x</script>' }, {}])
      h.assertSafeError(await h.api('PUT', `/api/templates/${tpl.id}/content`, { user: admin, body }), 400);
    h.assertSafeError(
      await h.api('PUT', `/api/templates/${builder.id}/content`, {
        user,
        body: { content_html: '<p>x</p>' },
      }),
      400,
      'шаблон конструктора',
    );
    h.assertSafeError(
      await h.api('PUT', `/api/templates/${tpl.id}/content`, { user, body: { content_html: '<p>x</p>' } }),
      403,
    );
  });

  test('заміна файлу: DOCX замість HTML; ID, публікація, підписки й налаштування наявних тегів зберігаються', async () => {
    const s = await subscribe(user, PARAMS);
    await h.api('PUT', `/api/templates/${tpl.id}/parameters`, {
      user: admin,
      body: { fields: { manager_name: { label: 'Керівник', required: true }, act_no: { label: 'Номер' } } },
    });
    const docx = await buildDocx([
      { style: 'Heading1', align: 'center', runs: ['Довідка для {{manager_name}}'] },
      { runs: ['Дата підпису {{signed_on}}'] },
    ]);
    const form = new FormData();
    form.append('file', new Blob([docx]), 'nova.docx');
    const r = await h.api('POST', `/api/templates/${tpl.id}/upload`, { user: admin, body: form });
    assert.equal(r.status, 200, r.text);
    const t = r.json.template;
    assert.equal(t.id, tpl.id);
    assert.equal(t.source_type, 'docx');
    assert.equal(t.name, 'Акт');
    assert.equal(t.is_published, true);
    assert.match(t.content_html, /<h1 style="text-align:center">Довідка для \{\{manager_name\}\}<\/h1>/);
    assert.deepEqual(t.parameter_settings.fields, {
      manager_name: { label: 'Керівник', required: true, type: 'text' },
    });
    assert.equal(
      (await h.query('SELECT active FROM subscriptions WHERE id=$1', [s.id])).rows[0].active,
      true,
    );
    const bad = new FormData();
    bad.append('file', new Blob(['x']), 'x.pdf');
    h.assertSafeError(
      await h.api('POST', `/api/templates/${tpl.id}/upload`, { user: admin, body: bad }),
      400,
    );
    const f2 = new FormData();
    f2.append('file', new Blob(['<p>x</p>']), 'a.html');
    h.assertSafeError(await h.api('POST', `/api/templates/${tpl.id}/upload`, { user, body: f2 }), 403);
    const f3 = new FormData();
    f3.append('file', new Blob(['<p>x</p>']), 'a.html');
    h.assertSafeError(
      await h.api('POST', `/api/templates/${builder.id}/upload`, { user: admin, body: f3 }),
      400,
    );
  });

  test(
    'після змін HTML, DOCX і конструктор генерують перегляд і PDF з правильними значеннями',
    { skip: noChrome },
    async () => {
      await h.api('PUT', `/api/templates/${tpl.id}/content`, {
        user: admin,
        body: { content_html: '<h2>Акт №{{act_no}}</h2><p>Керівник: {{manager_name}}</p>' },
      });
      const p = await h.api('POST', `/api/templates/${tpl.id}/pdf`, { user, body: { parameters: PARAMS } });
      assert.equal(p.status, 200);
      assert.match((await inspectPdf(p.buffer)).text, /Акт №5.*Керівник: Іваненко/s);
      const form = new FormData();
      form.append('file', new Blob([await buildDocx([{ runs: ['DOCX для {{manager_name}}'] }])]), 'd.docx');
      await h.api('POST', `/api/templates/${tpl.id}/upload`, { user: admin, body: form });
      const p2 = await h.api('POST', `/api/templates/${tpl.id}/pdf`, { user, body: { parameters: PARAMS } });
      assert.match((await inspectPdf(p2.buffer)).text, /DOCX для Іваненко/);
      const b = await h.api('POST', `/api/templates/${builder.id}/preview`, {
        user,
        body: { parameters: { manager_name: 'Петренко' } },
      });
      assert.equal(b.status, 200);
      assert.match(b.json.html, /Для Петренко/);
      assert.match(b.json.html, /SF-1/);
    },
  );

  test('міграція 003 ідемпотентна; без неї застосунок працює, а архівування повертає 503 з підказкою', async () => {
    const mig = await readFile(
      new URL('../sql/migrations/003_template_archive.sql', import.meta.url),
      'utf8',
    );
    await h.query(mig);
    await h.query(mig);
    await h.query('ALTER TABLE templates DROP COLUMN deleted_at, DROP COLUMN deleted_by');
    resetArchiveCache(); // лише тестова БД
    try {
      const l = await list();
      assert.equal(l.status, 200);
      assert.equal(l.json.archive_supported, false);
      assert.deepEqual(await catalog(), ['Акт', 'Чернетка користувача']);
      assert.equal(
        (await h.api('POST', `/api/templates/${tpl.id}/preview`, { user, body: { parameters: PARAMS } }))
          .status,
        200,
      );
      assert.equal((await h.api('GET', '/api/reports', { user })).status, 200);
      assert.equal((await h.api('GET', '/api/subscriptions', { user })).status, 200);
      const d = await h.api('DELETE', `/api/templates/${tpl.id}`, { user: admin });
      h.assertSafeError(d, 503);
      assert.match(d.json.error, /міграцію/);
      h.assertSafeError(await h.api('POST', `/api/templates/${tpl.id}/restore`, { user: admin }), 503);
      assert.equal(
        (await h.query('SELECT count(*)::int n FROM templates')).rows[0].n,
        2,
        'без міграції нічого не видалено',
      );
    } finally {
      await applySchema(h.pool);
      resetArchiveCache();
    }
    assert.equal((await h.api('DELETE', `/api/templates/${tpl.id}`, { user: admin })).status, 200);
  });
});
