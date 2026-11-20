// Налаштування змінних тегів і динамічні параметри через API (P2-B). Працює тільки з окремою тестовою БД;
// перевірки з PDF використовують реальний Chrome (пропускаються, якщо Chrome недоступний).
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import nodemailer from 'nodemailer';
import { createHarness, chromeAvailable } from './support/harness.js';
import { inspectPdf } from './support/pdfInspect.js';

const h = await createHarness();
const { runScheduledMail } = h.skip ? {} : await import('../src/scheduler.js');
const { applySchema } = await import('../src/schema.js');
const noChrome = chromeAvailable() ? false : 'Chrome недоступний';
const HTML = `<h2>Акт №{{act_no}}</h2><p>Керівник: {{manager_name}}</p><p>Регіон: {{region}}</p><p>Ліміт: {{amount_limit}} грн, підписано {{signed_on}}</p>
<p>Відділ: {{department}}; період {{period_start}} — {{period_end}}</p><table><tbody>{{#each rows}}<tr><td>{{document_no}}</td><td>{{amount}}</td></tr>{{/each}}</tbody></table><p>Разом: {{grand_total}}</p>`;
const SETTINGS = {
  fields: {
    manager_name: { label: 'ПІБ керівника', required: true, type: 'text' },
    act_no: { label: 'Номер акта', required: true, type: 'number' },
    amount_limit: { label: 'Ліміт', type: 'number' },
    signed_on: { label: 'Дата підпису', type: 'date' },
    region: { label: 'Регіон', type: 'select', source: 'manual', options: ['Київ', 'Львів'] },
    department: { label: 'Відділ продажу' },
  },
};
const VALUES = {
  manager_name: 'Коваленко О.М.',
  act_no: '17',
  amount_limit: '2500,75',
  signed_on: '2026-11-18',
  region: 'Львів',
  department: 'Опт',
  date_from: '2026-10-01',
  date_to: '2026-10-31',
};

describe('Змінні теги та динамічні параметри через API', { skip: h.skip }, () => {
  let admin,
    user,
    other,
    tpl,
    n = 0;
  before(() => h.start());
  after(() => h.stop());
  beforeEach(async () => {
    await h.resetDb();
    admin = await h.createUser(`admin${n}@t.test`, { role: 'admin' });
    user = await h.createUser(`user${n}@t.test`);
    other = await h.createUser(`other${n++}@t.test`);
    await h.query(`INSERT INTO sales(document_no,customer,department,amount,sold_at) VALUES
   ('SF-1','ТОВ «Весна»','Опт',100.50,'2026-10-05'),('SF-2','ФОП Ковальчук','Роздріб',200.25,'2026-10-10'),('SF-3','ТОВ «Весна»','Опт',300,'2026-09-01')`);
    const f = new FormData();
    f.append('name', 'Акт з параметрами');
    f.append('file', new Blob([HTML]), 'act.html');
    const u = await h.api('POST', '/api/templates/upload', { user: admin, body: f });
    assert.equal(u.status, 201, u.text);
    tpl = u.json.template;
    await h.api('PUT', `/api/templates/${tpl.id}`, { user: admin, body: { is_published: true } });
  });
  const params = (id = tpl.id, as = user) => h.api('GET', `/api/templates/${id}/parameters`, { user: as });
  const save = (body, as = admin, id = tpl.id) =>
    h.api('PUT', `/api/templates/${id}/parameters`, { user: as, body });
  const preview = (parameters, as = user, id = tpl.id) =>
    h.api('POST', `/api/templates/${id}/preview`, { user: as, body: { parameters } });

  test('виявлення: поля форми з тегів; системні теги й поля рядків — окремо (бачить адміністратор)', async () => {
    const r = await params(tpl.id, admin);
    assert.equal(r.status, 200);
    assert.deepEqual(
      r.json.fields.map(f => [f.key, f.kind, f.type]),
      [
        ['date_from', 'filter', 'date'],
        ['date_to', 'filter', 'date'],
        ['department', 'filter', 'select'],
        ['act_no', 'custom', 'text'],
        ['manager_name', 'custom', 'text'],
        ['region', 'custom', 'text'],
        ['amount_limit', 'custom', 'text'],
        ['signed_on', 'custom', 'text'],
      ],
    );
    assert.deepEqual(r.json.system.map(s => s.key).sort(), [
      'grand_total',
      'period_end',
      'period_start',
      'rows',
    ]);
    assert.deepEqual(r.json.loopFields.sort(), ['amount', 'document_no']);
    assert.deepEqual(
      r.json.fields.find(f => f.key === 'department').options,
      ['Опт', 'Роздріб'],
      'список підрозділів з бази',
    );
    assert.ok(r.json.sources.some(s => s.id === 'customers'));
    const forUser = await params();
    assert.equal(forUser.status, 200);
    assert.equal(forUser.json.system, undefined, 'користувач отримує лише поля форми');
  });

  test('збереження та редагування налаштувань; відновлюються з БД (після перезапуску)', async () => {
    const r = await save(SETTINGS);
    assert.equal(r.status, 200, r.text);
    const stored = (await h.query('SELECT parameter_settings FROM templates WHERE id=$1', [tpl.id])).rows[0]
      .parameter_settings;
    assert.equal(stored.fields.manager_name.label, 'ПІБ керівника');
    // «Перезапуск»: стан бере лише з БД — новий запит повертає ті самі налаштування.
    const f = (await params()).json.fields;
    assert.deepEqual(
      f.map(x => [x.key, x.label, x.type, x.required]),
      [
        ['date_from', 'Дата початку', 'date', false],
        ['date_to', 'Дата кінця', 'date', false],
        ['department', 'Відділ продажу', 'select', false],
        ['act_no', 'Номер акта', 'number', true],
        ['manager_name', 'ПІБ керівника', 'text', true],
        ['region', 'Регіон', 'select', false],
        ['amount_limit', 'Ліміт', 'number', false],
        ['signed_on', 'Дата підпису', 'date', false],
      ],
    );
    assert.deepEqual(f.find(x => x.key === 'region').options, ['Київ', 'Львів']);
    // Редагування: зміна типу й приховування фільтра.
    assert.equal(
      (
        await save({
          fields: {
            ...SETTINGS.fields,
            region: { label: 'Клієнт', type: 'select', source: 'customers' },
            date_from: { hidden: true },
          },
        })
      ).status,
      200,
    );
    const f2 = (await params()).json.fields;
    assert.ok(!f2.some(x => x.key === 'date_from'), 'прихований фільтр не показується користувачу');
    assert.deepEqual(
      f2.find(x => x.key === 'region').options,
      ['ТОВ «Весна»', 'ФОП Ковальчук'],
      'значення з бази, без дублікатів, у порядку сортування БД',
    );
    assert.equal((await params(tpl.id, admin)).json.fields.find(x => x.key === 'date_from').hidden, true);
  });

  test('права: налаштовувати теги може лише адміністратор; доступ до чужих приватних шаблонів закрито', async () => {
    h.assertSafeError(await save(SETTINGS, user), 403);
    h.assertSafeError(await h.api('PUT', `/api/templates/${tpl.id}/parameters`, { body: SETTINGS }), 401);
    h.assertSafeError(await h.api('GET', `/api/templates/${tpl.id}/parameters`, {}), 401);
    h.assertSafeError(await h.api('GET', '/api/templates/not-a-uuid/parameters', { user }), 400);
    h.assertSafeError(
      await h.api('GET', '/api/templates/00000000-0000-4000-8000-000000000000/parameters', { user }),
      404,
    );
    const own = await h.api('POST', '/api/templates', {
      user: other,
      body: { name: 'Приватний', blocks: [{ type: 'text', content: '{{secret_note}}' }] },
    });
    h.assertSafeError(await params(own.json.template.id, user), 404);
    h.assertSafeError(await preview({}, user, own.json.template.id), 404);
    assert.equal((await params(own.json.template.id, other)).status, 200, 'власник бачить свій шаблон');
    assert.equal(
      (await params(own.json.template.id, admin)).status,
      200,
      'адміністратор бачить шаблони користувачів',
    );
    assert.equal(
      (await h.query('SELECT parameter_settings FROM templates WHERE id=$1', [tpl.id])).rows[0]
        .parameter_settings.fields,
      undefined,
      'налаштування не змінено',
    );
  });

  test('некоректні налаштування й назви тегів: 400 без внутрішніх деталей, не 500', async () => {
    for (const body of [
      null,
      'текст',
      [],
      { fields: null },
      { fields: { 'a.b': {} } },
      { fields: { "x'; DROP TABLE templates;--": {} } },
      { fields: { manager_name: { type: 'select', source: 'SELECT password_hash FROM users' } } },
      { fields: { manager_name: { label: { $gt: '' } } } },
      { fields: { date: { label: 'Дата' } } },
    ]) {
      const r = await h.api('PUT', `/api/templates/${tpl.id}/parameters`, {
        user: admin,
        body: body === null ? undefined : body,
        raw: body === null ? 'null' : undefined,
        headers: body === null ? { 'content-type': 'application/json' } : undefined,
      });
      h.assertSafeError(r, 400);
    }
    // Ключ __proto__ можна передати лише сирим JSON (в об'єктному літералі JS він задає прототип).
    h.assertSafeError(
      await h.api('PUT', `/api/templates/${tpl.id}/parameters`, {
        user: admin,
        raw: '{"fields":{"__proto__":{"label":"x"}}}',
      }),
      400,
    );
    h.assertSafeError(
      await h.api('PUT', `/api/templates/${tpl.id}/parameters`, {
        user: admin,
        raw: '{"fields":{"constructor":{"label":"x"}}}',
      }),
      400,
    );
    assert.equal((await h.query('SELECT count(*)::int n FROM templates')).rows[0].n, 1, 'таблиця ціла');
  });

  test("валідація значень на сервері: обов'язкові поля, типи, список, порядок дат — із назвою поля", async () => {
    await save(SETTINGS);
    const cases = [
      [{ ...VALUES, manager_name: '  ' }, 'manager_name', /Заповніть поле «ПІБ керівника»/],
      [{ ...VALUES, act_no: 'сімнадцять' }, 'act_no', /має бути числом/],
      [{ ...VALUES, signed_on: '31.11.2026' }, 'signed_on', /РРРР-ММ-ДД/],
      [{ ...VALUES, region: 'Одеса' }, 'region', /оберіть значення зі списку/],
      [{ ...VALUES, department: 'Неіснуючий' }, 'department', /оберіть значення зі списку/],
      [
        { ...VALUES, date_from: '2026-11-01', date_to: '2026-10-01' },
        'date_from',
        /Дата початку пізніше дати кінця/,
      ],
      [{ ...VALUES, manager_name: { $ne: '' } }, 'manager_name', /некоректне значення/],
    ];
    for (const [p, field, re] of cases) {
      for (const r of [
        await preview(p),
        await h.api('POST', `/api/templates/${tpl.id}/pdf`, { user, body: { parameters: p } }),
      ]) {
        h.assertSafeError(r, 400);
        assert.equal(r.json.field, field);
        assert.match(r.json.error, re);
      }
    }
    assert.equal(
      (await h.query('SELECT count(*)::int n FROM reports')).rows[0].n,
      0,
      'помилкові запити не потрапляють в історію',
    );
  });

  test('підстановка в HTML: значення введені користувачем; HTML/SQL у значеннях екрануються; системні теги не підмінити', async () => {
    await save(SETTINGS);
    const r = await preview({
      ...VALUES,
      manager_name: "<script>alert(1)</script> '; DROP TABLE sales;--",
      grand_total: '999',
      user: 'hacker',
      document_no: 'X',
    });
    assert.equal(r.status, 200, r.text);
    const html = r.json.html;
    assert.match(html, /Акт №17/);
    assert.match(html, /Керівник: &lt;script&gt;alert\(1\)&lt;\/script&gt; &#39;; DROP TABLE sales;--/);
    assert.ok(!html.includes('<script>alert'));
    assert.match(html, /Регіон: Львів/);
    assert.match(html, /Ліміт: 2500\.75 грн, підписано 2026-11-18/);
    assert.match(html, /Відділ: Опт; період 01.10.2026 — 31.10.2026/);
    assert.match(html, /<td>SF-1<\/td>/);
    assert.ok(!html.includes('SF-2'), 'фільтр підрозділу застосовано');
    assert.ok(!html.includes('SF-3'), 'фільтр дат застосовано');
    assert.match(html, /Разом: 100\.50/, 'системний тег не підмінено значенням з параметрів');
    assert.equal((await h.query('SELECT count(*)::int n FROM sales')).rows[0].n, 3);
  });

  test('підстановка в PDF і запис параметрів в історію', { skip: noChrome }, async () => {
    await save(SETTINGS);
    const r = await h.api('POST', `/api/templates/${tpl.id}/pdf`, { user, body: { parameters: VALUES } });
    assert.equal(r.status, 200, r.text.slice(0, 200));
    const pdf = await inspectPdf(r.buffer);
    for (const s of [
      'Акт №17',
      'Керівник: Коваленко О.М.',
      'Регіон: Львів',
      'Ліміт: 2500.75 грн, підписано 2026-11-18',
      'Відділ: Опт; період 01.10.2026 — 31.10.2026',
      'Разом: 100.50',
    ])
      assert.ok(pdf.text.includes(s), s);
    const hist = (await h.query('SELECT parameters FROM reports')).rows;
    assert.deepEqual(hist[0].parameters, {
      date_from: '2026-10-01',
      date_to: '2026-10-31',
      department: 'Опт',
      act_no: '17',
      manager_name: 'Коваленко О.М.',
      region: 'Львів',
      amount_limit: '2500.75',
      signed_on: '2026-11-18',
    });
  });

  test('сумісність: старий шаблон конструктора без налаштувань і старий формат параметрів', async () => {
    const blocks = [
      { type: 'heading', content: 'Звіт про продажі' },
      { type: 'text', content: 'Період: {{period_start}} — {{period_end}}' },
      { type: 'variable', content: 'department', label: 'Відділ' },
      {
        type: 'table',
        columns: [
          { key: 'document_no', label: 'Документ' },
          { key: 'amount', label: 'Сума' },
        ],
      },
      { type: 'variable', content: 'grand_total', label: 'Загалом' },
    ];
    const c = await h.api('POST', '/api/templates', {
      user: admin,
      body: { name: 'Старий', blocks, is_published: true },
    });
    await h.query("UPDATE templates SET parameter_settings='{}' WHERE id=$1", [c.json.template.id]);
    const f = (await params(c.json.template.id)).json.fields;
    assert.deepEqual(
      f.map(x => x.key),
      ['date_from', 'date_to', 'department'],
      'стандартні фільтри як у старій формі',
    );
    const old = { date_from: '2026-10-01', date_to: '2026-11-30', department: '' };
    const p = await preview(old, user, c.json.template.id);
    assert.equal(p.status, 200);
    assert.match(p.json.html, /Загалом:<\/strong> 300\.75/);
    const s = await h.api('POST', '/api/subscriptions', {
      user,
      body: { template_id: c.json.template.id, frequency: 'daily', send_at: '09:00', parameters: old },
    });
    assert.equal(s.status, 201);
    assert.deepEqual(s.json.subscription.parameters, { date_from: '2026-10-01', date_to: '2026-11-30' });
    assert.deepEqual((await h.api('GET', '/api/departments', { user })).json, {
      departments: ['Опт', 'Роздріб'],
    });
  });

  test('підписка: параметри перевіряються й зберігаються; розсилка підставляє їх у звіт; зміна налаштувань логується як помилка', async () => {
    await save(SETTINGS);
    h.assertSafeError(
      await h.api('POST', '/api/subscriptions', {
        user,
        body: {
          template_id: tpl.id,
          frequency: 'daily',
          send_at: '09:00',
          parameters: { ...VALUES, manager_name: '' },
        },
      }),
      400,
    );
    const s = await h.api('POST', '/api/subscriptions', {
      user,
      body: { template_id: tpl.id, frequency: 'daily', send_at: '09:00', parameters: VALUES },
    });
    assert.equal(s.status, 201, s.text);
    const sent = [],
      real = nodemailer.createTransport({ streamTransport: true, buffer: true });
    const transport = {
      async sendMail(m) {
        sent.push(m);
        return real.sendMail(m);
      },
    };
    const htmls = [];
    const renderPdf = async html => {
      htmls.push(html);
      return Buffer.from('%PDF-1.4');
    };
    await runScheduledMail({
      transport,
      renderPdf,
      now: { date: '2026-11-17', time: '09:00', weekday: 'Tue' },
    });
    assert.equal(sent.length, 1);
    assert.match(htmls[0], /Керівник: Коваленко О\.М\./);
    assert.match(htmls[0], /Регіон: Львів/);
    // Адміністратор додав нове обов'язкове поле, якого немає в підписці → лист не надсилається, у журналі — зрозуміла причина.
    await save({
      fields: { ...SETTINGS.fields, amount_limit: { label: 'Ліміт', type: 'number', required: true } },
    });
    await h.query("UPDATE subscriptions SET parameters=parameters-'amount_limit'");
    await runScheduledMail({
      transport,
      renderPdf,
      now: { date: '2026-11-18', time: '09:00', weekday: 'Wed' },
    });
    assert.equal(sent.length, 1);
    const logs = (await h.query('SELECT status,details FROM mail_logs ORDER BY created_at')).rows;
    // P2-D: несумісність налаштувань підписки з шаблоном — окремий статус config_error (без повторів SMTP).
    assert.deepEqual(logs, [
      { status: 'sent', details: '' },
      { status: 'config_error', details: 'Налаштування підписки потребують уваги: Заповніть поле «Ліміт»' },
    ]);
  });

  test('міграція: ідемпотентна; без неї застосунок працює з типовими полями, а збереження налаштувань — 503 із підказкою', async () => {
    const mig = await readFile(
      new URL('../sql/migrations/002_template_parameter_settings.sql', import.meta.url),
      'utf8',
    );
    await h.query(mig);
    await h.query(mig);
    await h.query('ALTER TABLE templates DROP COLUMN parameter_settings'); // лише тестова БД (перевіряє harness)
    try {
      const f = await params();
      assert.equal(f.status, 200);
      assert.ok(f.json.fields.some(x => x.key === 'manager_name'));
      assert.equal((await preview(VALUES)).status, 200, 'генерація працює без міграції');
      const r = await save(SETTINGS);
      h.assertSafeError(r, 503);
      assert.match(r.json.error, /міграцію/);
    } finally {
      await applySchema(h.pool);
    }
    assert.equal((await save(SETTINGS)).status, 200, 'після міграції налаштування зберігаються');
  });
});
