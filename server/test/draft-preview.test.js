// P2-E: попередній перегляд незбережених змін (draft-preview / draft-pdf-preview).
// Перевіряє: авторизацію й права, ту саму валідацію й очищення, що й під час збереження, екранування маркерів
// і значень, відсутність записів у БД, окремий ліміт HTML-перегляду й суворіший PDF-ліміт, багатосторінковий PDF.
// Лише тестова БД.
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, chromeAvailable } from './support/harness.js';
import { sanitizeTemplateHtml } from '../src/importer.js';
import { inspectPdf, findItem } from './support/pdfInspect.js';

const h = await createHarness({
  DRAFT_PREVIEW_RATE_LIMIT_PER_MIN: '25',
  PDF_RATE_LIMIT_PER_MIN: '4',
  DRAFT_HTML_PREVIEW_RATE_LIMIT_PER_MIN: '6',
});
const noChrome = !chromeAvailable() && 'Chrome недоступний';

describe('Попередній перегляд чернеток (P2-E)', { skip: h.skip }, () => {
  let admin,
    user,
    other,
    n = 0;
  before(() => h.start());
  after(() => h.stop());
  beforeEach(async () => {
    await h.resetDb();
    admin = await h.createUser(`dp-admin${n}@t.test`, { role: 'admin' });
    user = await h.createUser(`dp-user${n}@t.test`);
    other = await h.createUser(`dp-other${n++}@t.test`);
    await h.query(
      "INSERT INTO sales(document_no,customer,department,amount,sold_at) VALUES('SF-1','ТОВ «Весна»','Опт',5250,'2026-10-11'),('SF-2','ФОП Ковальчук','Роздріб',100,'2026-09-01')",
    );
  });
  const draft = (body, who = user) => h.api('POST', '/api/templates/draft-preview', { user: who, body });
  const blocks = [
    { type: 'heading', content: 'Звіт про продажі' },
    { type: 'text', content: 'Рядок 1\nРядок 2 для {{manager_name}}' },
    { type: 'variable', content: 'manager_name', label: 'Менеджер' },
    {
      type: 'table',
      columns: [
        { key: 'document_no', label: 'Документ' },
        { key: 'customer', label: 'Клієнт' },
      ],
    },
    { type: 'variable', content: 'grand_total', label: 'Разом' },
  ];
  async function snapshot() {
    const out = {};
    for (const t of ['users', 'templates', 'reports', 'subscriptions', 'mail_logs', 'sales'])
      out[t] = (
        await h.query(
          `SELECT count(*)::int n, md5(coalesce(string_agg(x::text,'|' ORDER BY x::text),'')) h FROM ${t} x`,
        )
      ).rows[0];
    return out;
  }
  async function imported(owner = admin, html = '<p>Імпорт для {{manager_name}}</p>') {
    const form = new FormData();
    form.append('name', 'Імпортований');
    form.append('file', new Blob([html], { type: 'text/html' }), 't.html');
    const r = await h.api('POST', '/api/templates/upload', { user: admin, body: form });
    assert.equal(r.status, 201, r.text);
    if (owner.id !== admin.id)
      await h.query('UPDATE templates SET owner_id=$2 WHERE id=$1', [r.json.template.id, owner.id]);
    return r.json.template;
  }

  test('P2-E.1: тіло до 5 МБ розбирається лише після авторизації й ліміту (некоректний JSON → 401/429, не 400)', async () => {
    const bad = '{"blocks":[ НЕКОРЕКТНИЙ JSON ' + 'x'.repeat(1024 * 1024);
    for (const p of ['/api/templates/draft-preview', '/api/templates/draft-pdf-preview'])
      h.assertSafeError(await h.api('POST', p, { raw: bad }), 401);
    const u = await h.createUser('dp-order@t.test');
    for (let i = 0; i < 25; i++)
      assert.equal((await draft({ blocks: [{ type: 'text', content: 'x' }] }, u)).status, 200);
    h.assertSafeError(
      await h.api('POST', '/api/templates/draft-preview', { user: u, raw: bad }),
      429,
      'понад ліміт тіло не розбирається',
    );
    const r = await h.api('POST', '/api/templates/draft-preview', { user: user, raw: bad });
    h.assertSafeError(r, 400);
    assert.match(r.json.error, /JSON/, 'авторизований запит у межах ліміту — звичайна помилка формату');
  });

  test('P2-E.1: окремий ліміт HTML-чернеток (6/хв у тесті): спільний для HTML- і PDF-перегляду, діє до очищення; блоки — окремо', async () => {
    const a = await h.createUser('dp-html-limit@t.test', { role: 'admin' });
    const t = await imported(a);
    for (let i = 0; i < 5; i++)
      assert.equal((await draft({ template_id: t.id, content_html: `<p>Версія ${i}</p>` }, a)).status, 200);
    // Шоста HTML-чернетка — через PDF-перегляд (той самий лічильник), якщо доступний Chrome.
    const sixth = noChrome
      ? await draft({ template_id: t.id, content_html: '<p>6</p>' }, a)
      : await h.api('POST', '/api/templates/draft-pdf-preview', {
          user: a,
          body: { template_id: t.id, content_html: '<p>6</p>' },
        });
    assert.equal(sixth.status, 200, sixth.text);
    const over = await draft({ template_id: t.id, content_html: '<p>7</p>' }, a);
    h.assertSafeError(over, 429);
    assert.ok(Number(over.headers.get('retry-after')) > 0);
    if (!noChrome)
      h.assertSafeError(
        await h.api('POST', '/api/templates/draft-pdf-preview', {
          user: a,
          body: { template_id: t.id, content_html: '<p>8</p>' },
        }),
        429,
      );
    // Ліміт діє ДО перевірки й очищення HTML: некоректний вміст отримує 429, а не 400.
    h.assertSafeError(await draft({ template_id: t.id, content_html: 12345 }, a), 429);
    // Перегляд блоків конструктора — окремий ліміт (120/хв у робочому режимі).
    assert.equal((await draft({ blocks: [{ type: 'text', content: 'x' }] }, a)).status, 200);
    // Ліміт — для кожного користувача окремо.
    const b = await h.createUser('dp-html-limit2@t.test', { role: 'admin' });
    assert.equal((await draft({ template_id: t.id, content_html: '<p>x</p>' }, b)).status, 200);
  });

  test('без авторизації — 401 для обох маршрутів', async () => {
    h.assertSafeError(await h.api('POST', '/api/templates/draft-preview', { body: { blocks } }), 401);
    h.assertSafeError(await h.api('POST', '/api/templates/draft-pdf-preview', { body: { blocks } }), 401);
  });

  test('новий шаблон: той самий HTML, що й після збереження; дані з БД; маркери для полів без значення', async () => {
    const r = await draft({ name: 'Чернетка', blocks });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    const { html, meta } = r.json;
    assert.match(html, /<h1>Чернетка<\/h1>/);
    assert.match(html, /<h2>Звіт про продажі<\/h2>/);
    assert.match(html, /Рядок 1<br>Рядок 2 для ‹manager_name›/);
    assert.match(html, /<strong>Менеджер:<\/strong> ‹manager_name›/);
    assert.match(html, /<td>SF-1<\/td><td>ТОВ «Весна»<\/td>/);
    assert.match(html, /5350\.00/);
    assert.equal(meta.total_count, 2);
    // Той самий документ, що дає збережений шаблон (окрім маркерів): зберігаємо й порівнюємо перегляд.
    const saved = (await h.api('POST', '/api/templates', { user, body: { name: 'Чернетка', blocks } })).json
      .template;
    const real = (
      await h.api('POST', `/api/templates/${saved.id}/preview`, {
        user,
        body: { parameters: { manager_name: '‹manager_name›' } },
      })
    ).json.html;
    assert.equal(html, real, 'перегляд чернетки = перегляд збереженого шаблону з тими самими значеннями');
  });

  test('звичайна генерація маркерів не показує (порожнє значення, як і раніше)', async () => {
    const saved = (await h.api('POST', '/api/templates', { user, body: { name: 'Шаблон', blocks } })).json
      .template;
    const real = (await h.api('POST', `/api/templates/${saved.id}/preview`, { user, body: {} })).json.html;
    assert.doesNotMatch(real, /‹|›/);
    assert.match(real, /<strong>Менеджер:<\/strong> <\/p>/);
  });

  test('XSS: текст, підписи, назва й значення параметрів екрануються; маркер із «небезпечним» підписом — теж', async () => {
    const evil = '<script>alert(1)</script><img src=x onerror=alert(2)>';
    const r = await draft({
      name: evil,
      blocks: [
        { type: 'heading', content: evil },
        { type: 'text', content: evil + '{{note}}' },
        { type: 'variable', content: 'note', label: evil },
        { type: 'table', columns: [{ key: 'customer', label: evil }] },
      ],
      parameters: { note: '"><svg onload=alert(3)>' },
    });
    assert.equal(r.status, 200, r.text);
    const body = r.json.html.split('<body>')[1];
    // Жодного справжнього тегу чи атрибута-обробника — лише екранований текст.
    assert.doesNotMatch(body, /<(script|img|svg)\b|<[^>]*\son\w+=/i);
    assert.match(body, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.match(body, /&quot;&gt;&lt;svg onload=alert\(3\)&gt;/);
    // Підпис поля з HTML (налаштування адміністратора) — маркер екранується.
    const saved = (
      await h.api('POST', '/api/templates', {
        user: admin,
        body: { name: 'Т', blocks: [{ type: 'variable', content: 'note', label: 'Примітка' }] },
      })
    ).json.template;
    assert.equal(
      (
        await h.api('PUT', `/api/templates/${saved.id}/parameters`, {
          user: admin,
          body: { fields: { note: { label: '<b onmouseover=x>Примітка</b>' } } },
        })
      ).status,
      200,
    );
    const m = await draft(
      { template_id: saved.id, blocks: [{ type: 'variable', content: 'note', label: 'Примітка' }] },
      admin,
    );
    assert.match(m.json.html, /‹&lt;b onmouseover=x&gt;Примітка&lt;\/b&gt;›/);
    assert.doesNotMatch(m.json.html.split('<body>')[1], /<b /);
  });

  test('валідація з прив’язкою до блоку й колонки (field для підсвічування)', async () => {
    let r = await draft({
      blocks: [
        { type: 'text', content: 'ok' },
        { type: 'variable', content: '1bad name' },
      ],
    });
    h.assertSafeError(r, 400);
    assert.equal(r.json.field, 'blocks.1');
    assert.match(r.json.error, /^Блок 2: недопустима змінна/);
    r = await draft({
      blocks: [
        {
          type: 'table',
          columns: [
            { key: 'document_no', label: 'A' },
            { key: 'a b}}', label: 'B' },
          ],
        },
      ],
    });
    h.assertSafeError(r, 400);
    assert.equal(r.json.field, 'blocks.0.columns.1');
    assert.match(r.json.error, /^Блок 1, колонка 2: недопустимий ключ/);
    r = await draft({ blocks: [{ type: 'table', columns: [] }] });
    h.assertSafeError(r, 400);
    assert.match(r.json.error, /від 1 до 12 колонок/);
    r = await draft({ blocks: [{ type: 'image', content: 'x' }] });
    h.assertSafeError(r, 400);
    assert.match(r.json.error, /недопустимий тип блоку/);
    h.assertSafeError(await draft({ blocks: Array(41).fill({ type: 'text', content: 'x' }) }), 400);
    h.assertSafeError(await draft({}), 400);
    h.assertSafeError(await draft({ blocks, content_html: '<p>x</p>' }), 400);
    h.assertSafeError(await draft({ name: 'x'.repeat(181), blocks }), 400);
    h.assertSafeError(await draft({ name: { a: 1 }, blocks }), 400);
    h.assertSafeError(await draft({ blocks, template_id: 'abc' }), 400);
    // Параметри перевіряються так само, як під час генерації.
    r = await draft({ blocks, parameters: { date_from: '2026-02-30' } });
    h.assertSafeError(r, 400);
    assert.equal(r.json.field, 'date_from');
    r = await draft({ blocks, parameters: { department: 'Неіснуючий' } });
    h.assertSafeError(r, 400);
    assert.equal(r.json.field, 'department');
    r = await draft({ blocks, parameters: { date_from: '2026-10-01', department: 'Опт' } });
    assert.equal(r.status, 200);
    assert.match(r.json.html, /SF-1/);
    assert.doesNotMatch(r.json.html, /SF-2/);
  });

  test('права: чужий шаблон — 404/403, архівний — 404; адміністратор може переглядати чужі', async () => {
    const mine = (await h.api('POST', '/api/templates', { user, body: { name: 'Мій', blocks } })).json
      .template;
    h.assertSafeError(await draft({ template_id: mine.id, blocks }, other), 404, 'чужа чернетка не видна');
    assert.equal((await draft({ template_id: mine.id, blocks }, admin)).status, 200);
    const pub = (
      await h.api('POST', '/api/templates', {
        user: admin,
        body: { name: 'Опублікований', blocks, is_published: true },
      })
    ).json.template;
    h.assertSafeError(
      await draft({ template_id: pub.id, blocks }, user),
      403,
      'опублікований чужий шаблон не можна редагувати',
    );
    assert.equal((await h.api('DELETE', '/api/templates/' + mine.id, { user })).status, 200);
    h.assertSafeError(await draft({ template_id: mine.id, blocks }), 404);
    h.assertSafeError(await draft({ template_id: '00000000-0000-4000-8000-000000000000', blocks }), 404);
  });

  test('імпортований HTML: те саме очищення, що й під час збереження; лише власник або адміністратор; шаблон не змінюється', async () => {
    const t = await imported(user);
    const raw =
      '<h2 onclick="alert(1)">Заголовок</h2><p>Текст для {{manager_name}}</p><script>alert(2)</script>' +
      '<a href="javascript:alert(3)">посилання</a><img src="https://evil.example/x.png"><iframe src="https://evil.example"></iframe>' +
      '<p style="background:url(https://evil.example/t.gif);color:red">стиль</p>';
    const before = await snapshot();
    const r = await draft({ template_id: t.id, content_html: raw });
    assert.equal(r.status, 200, r.text);
    const body = r.json.html.split('<body>')[1];
    assert.doesNotMatch(body, /<script|onclick|javascript:|evil\.example|<iframe/i);
    assert.match(body, /Текст для ‹manager_name›/);
    // Вміст — саме той, що дало б збереження (sanitizeTemplateHtml), з підставленими значеннями.
    const clean = sanitizeTemplateHtml(raw).replace('{{manager_name}}', '‹manager_name›');
    assert.ok(body.includes(clean), 'той самий результат очищення');
    assert.deepEqual(await snapshot(), before, 'шаблон і БД не змінилися');
    h.assertSafeError(await draft({ template_id: t.id, content_html: raw }, other), 404);
    const pubImported = await imported(admin);
    await h.query('UPDATE templates SET is_published=true WHERE id=$1', [pubImported.id]);
    h.assertSafeError(await draft({ template_id: pubImported.id, content_html: raw }, user), 403);
    assert.equal((await draft({ template_id: pubImported.id, content_html: raw }, admin)).status, 200);
    const r2 = await draft({ template_id: t.id, content_html: '<script>only()</script>' });
    h.assertSafeError(r2, 400);
    assert.match(r2.json.error, /не містить тексту/);
    h.assertSafeError(await draft({ content_html: '<p>x</p>' }), 400, 'HTML без шаблону не приймається');
    const builder = (await h.api('POST', '/api/templates', { user, body: { name: 'Б', blocks } })).json
      .template;
    h.assertSafeError(await draft({ template_id: builder.id, content_html: '<p>x</p>' }), 400);
    h.assertSafeError(await draft({ template_id: t.id, blocks }), 400);
  });

  test('налаштування тегів: чернетка бачить збережені підписи; видалені теги не «оживають»; БД не змінюється', async () => {
    const saved = (
      await h.api('POST', '/api/templates', {
        user: admin,
        body: { name: 'Т', blocks: [{ type: 'variable', content: 'manager_name', label: 'Менеджер' }] },
      })
    ).json.template;
    await h.api('PUT', `/api/templates/${saved.id}/parameters`, {
      user: admin,
      body: { fields: { manager_name: { label: 'ПІБ менеджера', required: true } } },
    });
    const before = await snapshot();
    const r = await draft(
      {
        template_id: saved.id,
        blocks: [
          { type: 'variable', content: 'manager_name', label: 'Менеджер' },
          { type: 'text', content: '{{region}}' },
        ],
      },
      admin,
    );
    assert.equal(r.status, 200, r.text);
    assert.match(r.json.html, /‹ПІБ менеджера›/);
    assert.match(r.json.html, /‹region›/);
    assert.deepEqual(await snapshot(), before);
    // Збереження блоків без тегу manager_name прибирає його налаштування (так само, як для HTML-шаблонів).
    assert.equal(
      (
        await h.api('PUT', '/api/templates/' + saved.id, {
          user: admin,
          body: { blocks: [{ type: 'text', content: '{{region}}' }] },
        })
      ).status,
      200,
    );
    const {
      rows: [t],
    } = await h.query('SELECT parameter_settings FROM templates WHERE id=$1', [saved.id]);
    assert.equal(t.parameter_settings?.fields?.manager_name, undefined);
  });

  test('паралельні запити чернеток: кожна відповідь відповідає своєму запиту; БД без змін', async () => {
    const before = await snapshot();
    const rs = await Promise.all(
      [...Array(8)].map((_, i) =>
        draft({ name: 'Версія ' + i, blocks: [{ type: 'text', content: 'Текст версії ' + i }] }),
      ),
    );
    rs.forEach((r, i) => {
      assert.equal(r.status, 200);
      assert.match(r.json.html, new RegExp(`<h1>Версія ${i}</h1>`));
      assert.match(r.json.html, new RegExp(`Текст версії ${i}<`));
    });
    assert.deepEqual(await snapshot(), before);
  });

  test('окремий ліміт HTML-перегляду (25/хв у тесті) не впливає на перегляд збереженого шаблону', async () => {
    const u = await h.createUser('dp-limit@t.test');
    const saved = (await h.api('POST', '/api/templates', { user: u, body: { name: 'Т', blocks } })).json
      .template;
    for (let i = 0; i < 25; i++)
      assert.equal((await draft({ blocks: [{ type: 'text', content: 'x' + i }] }, u)).status, 200);
    const r = await draft({ blocks }, u);
    h.assertSafeError(r, 429);
    assert.ok(Number(r.headers.get('retry-after')) > 0);
    assert.equal(
      (await h.api('POST', `/api/templates/${saved.id}/preview`, { user: u, body: {} })).status,
      200,
      'інший ліміт',
    );
    assert.equal((await draft({ blocks }, user)).status, 200, 'ліміт — для кожного користувача окремо');
  });

  test(
    'draft-pdf-preview: багатосторінковий A4, кирилиця, ті самі дані й маркери, що в HTML; БД без змін; суворіший ліміт',
    { skip: noChrome },
    async () => {
      const u = await h.createUser('dp-pdf@t.test');
      const long = [
        { type: 'heading', content: 'Довгий документ' },
        ...Array.from({ length: 30 }, (_, i) => ({
          type: 'text',
          content:
            `Абзац ${i + 1}. ` + 'Український текст із переносами рядків і літерами ґ, є, ї, і. '.repeat(8),
        })),
        { type: 'variable', content: 'manager_name', label: 'Менеджер' },
        {
          type: 'table',
          columns: [
            { key: 'document_no', label: 'Документ' },
            { key: 'customer', label: 'Клієнт' },
          ],
        },
      ];
      const before = await snapshot();
      const r = await h.api('POST', '/api/templates/draft-pdf-preview', {
        user: u,
        body: { name: 'Чернетка PDF', blocks: long },
      });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.headers.get('content-type'), 'application/pdf');
      assert.equal(r.headers.get('cache-control'), 'no-store');
      const pdf = await inspectPdf(r.buffer);
      assert.ok(pdf.pageCount >= 3, `сторінок: ${pdf.pageCount}`);
      for (const p of pdf.pages) {
        assert.ok(Math.abs(p.width - 210) < 0.5 && Math.abs(p.height - 297) < 0.5, 'A4');
      }
      assert.ok(findItem(pdf, /Абзац 30\./), 'останній абзац на місці');
      assert.match(pdf.text, /ґ, є, ї, і/);
      assert.match(pdf.text, /Менеджер:\s*‹manager_name›/);
      assert.match(pdf.text, /SF-1/);
      const html = (await draft({ name: 'Чернетка PDF', blocks: long }, u)).json.html;
      assert.match(html, /‹manager_name›/);
      assert.match(html, /SF-1/);
      assert.deepEqual(await snapshot(), before, 'історія звітів не поповнюється');
      // Спільний з /pdf ліміт (4/хв у тесті): 1 використано вище.
      for (let i = 0; i < 3; i++)
        assert.equal(
          (
            await h.api('POST', '/api/templates/draft-pdf-preview', {
              user: u,
              body: { blocks: [{ type: 'text', content: 'x' }] },
            })
          ).status,
          200,
        );
      h.assertSafeError(
        await h.api('POST', '/api/templates/draft-pdf-preview', {
          user: u,
          body: { blocks: [{ type: 'text', content: 'x' }] },
        }),
        429,
      );
      const saved = (await h.api('POST', '/api/templates', { user: u, body: { name: 'Т', blocks } })).json
        .template;
      h.assertSafeError(
        await h.api('POST', `/api/templates/${saved.id}/pdf`, { user: u, body: {} }),
        429,
        'той самий ліміт, що й для /pdf',
      );
    },
  );
});
