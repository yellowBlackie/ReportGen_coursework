// P2-E.1: розмір тіла й порядок обробки для збереження шаблонів і редагування HTML.
//  - тіло POST /api/templates, PUT /api/templates/:id (до 1 МБ) і PUT /api/templates/:id/content (до 5 МБ)
//    розбирається лише ПІСЛЯ авторизації: неавторизований запит отримує 401, навіть із великим чи некоректним тілом;
//  - шаблон із максимально дозволеним вмістом (40 блоків по 4000 символів кирилицею) зберігається й відкривається;
//  - перевищення розміру — 413 з безпечним повідомленням; інші маршрути — з попереднім глобальним лімітом.
// Лише тестова БД.
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from './support/harness.js';

const h = await createHarness();
const RANDOM = '00000000-0000-4000-8000-000000000000';
const maxBlocks = () =>
  Array.from({ length: 40 }, (_, i) => ({ type: 'text', content: (i % 2 ? 'Ї' : 'щ').repeat(4000) }));

describe('Розмір тіла й порядок обробки (P2-E.1)', { skip: h.skip }, () => {
  let admin,
    user,
    other,
    n = 0;
  before(() => h.start());
  after(() => h.stop());
  beforeEach(async () => {
    await h.resetDb();
    admin = await h.createUser(`bl-admin${n}@t.test`, { role: 'admin' });
    user = await h.createUser(`bl-user${n}@t.test`);
    other = await h.createUser(`bl-other${n++}@t.test`);
  });
  async function imported() {
    const form = new FormData();
    form.append('name', 'Імпорт');
    form.append('file', new Blob(['<p>Текст {{manager_name}}</p>'], { type: 'text/html' }), 't.html');
    const r = await h.api('POST', '/api/templates/upload', { user: admin, body: form });
    assert.equal(r.status, 201, r.text);
    return r.json.template;
  }

  test('без авторизації тіло не розбирається: некоректний або великий JSON → 401 (не 400/413)', async () => {
    const t = await imported();
    const bad = '{"name":"x","blocks":[ НЕКОРЕКТНИЙ ' + 'x'.repeat(2 * 1024 * 1024);
    for (const [method, path] of [
      ['POST', '/api/templates'],
      ['PUT', '/api/templates/' + t.id],
      ['PUT', `/api/templates/${t.id}/content`],
      ['POST', '/api/templates/draft-preview'],
      ['POST', '/api/templates/draft-pdf-preview'],
    ]) {
      h.assertSafeError(await h.api(method, path, { raw: bad }), 401);
      h.assertSafeError(await h.api(method, path, { raw: '{"a":' }), 401);
    }
    // Понад 5 МБ без авторизації — теж 401, а не 413.
    h.assertSafeError(
      await h.api('PUT', `/api/templates/${t.id}/content`, {
        raw: JSON.stringify({ content_html: 'x'.repeat(6 * 1024 * 1024) }),
      }),
      401,
    );
  });

  test('шаблон із максимально дозволеним вмістом: перегляд, збереження, відкриття й повторне збереження', async () => {
    const blocks = maxBlocks();
    const size = Buffer.byteLength(JSON.stringify({ name: 'Максимальний', blocks }));
    assert.ok(
      size > 300 * 1024,
      `розмір тіла ${Math.round(size / 1024)} КБ — більше за глобальний ліміт 300 КБ`,
    );
    assert.equal(
      (await h.api('POST', '/api/templates/draft-preview', { user, body: { name: 'Максимальний', blocks } }))
        .status,
      200,
    );
    const r = await h.api('POST', '/api/templates', { user, body: { name: 'Максимальний', blocks } });
    assert.equal(r.status, 201, r.text);
    const opened = await h.api('GET', '/api/templates/' + r.json.template.id, { user });
    assert.equal(opened.status, 200);
    assert.equal(opened.json.template.blocks.length, 40);
    assert.equal(opened.json.template.blocks[1].content, 'Ї'.repeat(4000));
    const upd = await h.api('PUT', '/api/templates/' + r.json.template.id, {
      user,
      body: { name: 'Максимальний (ред.)', blocks },
    });
    assert.equal(upd.status, 200, upd.text);
    // Валідація блоків лишилася: 41 блок або 4001 символ — 400.
    h.assertSafeError(
      await h.api('POST', '/api/templates', {
        user,
        body: { name: 'x', blocks: [...blocks, { type: 'text', content: 'x' }] },
      }),
      400,
    );
    h.assertSafeError(
      await h.api('POST', '/api/templates', {
        user,
        body: { name: 'x', blocks: [{ type: 'text', content: 'x'.repeat(4001) }] },
      }),
      400,
    );
  });

  test('413 понад ліміт (1 МБ для шаблонів, 5 МБ для HTML); 403/404 — як і раніше; коректні запити працюють', async () => {
    const big = JSON.stringify({
      name: 'x',
      blocks: [{ type: 'text', content: 'x'.repeat(1024 * 1024 + 10) }],
    });
    const r = await h.api('POST', '/api/templates', { user, raw: big });
    h.assertSafeError(r, 413);
    assert.equal(r.json.error, 'Завеликий запит');
    const mine = (
      await h.api('POST', '/api/templates', {
        user,
        body: { name: 'Мій', blocks: [{ type: 'text', content: 'a' }] },
      })
    ).json.template;
    h.assertSafeError(await h.api('PUT', '/api/templates/' + mine.id, { user, raw: big }), 413);
    // Права доступу без змін.
    h.assertSafeError(
      await h.api('PUT', '/api/templates/' + mine.id, { user: other, body: { name: 'Чуже' } }),
      404,
    );
    const pub = (
      await h.api('POST', '/api/templates', {
        user: admin,
        body: { name: 'Опубл.', blocks: [{ type: 'text', content: 'a' }], is_published: true },
      })
    ).json.template;
    h.assertSafeError(await h.api('PUT', '/api/templates/' + pub.id, { user, body: { name: 'Чуже' } }), 403);
    h.assertSafeError(await h.api('PUT', '/api/templates/' + RANDOM, { user, body: { name: 'x' } }), 404);
    // HTML імпортованого шаблону: до 5 МБ — дозволено (як раніше), понад — 413; чужий — 403/404; очищення працює.
    const t = await imported();
    const ok = await h.api('PUT', `/api/templates/${t.id}/content`, {
      user: admin,
      body: {
        content_html:
          '<p>Новий текст</p><script>alert(1)</script>' + '<p>' + 'ж'.repeat(1024 * 1024) + '</p>',
      },
    });
    assert.equal(ok.status, 200, ok.text);
    assert.doesNotMatch(ok.json.template.content_html, /<script/);
    h.assertSafeError(
      await h.api('PUT', `/api/templates/${t.id}/content`, {
        user: admin,
        raw: JSON.stringify({ content_html: 'x'.repeat(5 * 1024 * 1024 + 100) }),
      }),
      413,
    );
    h.assertSafeError(
      await h.api('PUT', `/api/templates/${t.id}/content`, { user, body: { content_html: '<p>x</p>' } }),
      404,
    );
    await h.query('UPDATE templates SET is_published=true WHERE id=$1', [t.id]);
    h.assertSafeError(
      await h.api('PUT', `/api/templates/${t.id}/content`, { user, body: { content_html: '<p>x</p>' } }),
      403,
    );
    h.assertSafeError(
      await h.api('PUT', `/api/templates/${t.id}/content`, { user: admin, raw: '{"content_html":' }),
      400,
    );
  });

  test('інші маршрути: глобальний ліміт 300 КБ без змін', async () => {
    const mine = (
      await h.api('POST', '/api/templates', {
        user,
        body: { name: 'Мій', blocks: [{ type: 'text', content: '{{manager_name}}' }] },
      })
    ).json.template;
    const r = await h.api('POST', `/api/templates/${mine.id}/preview`, {
      user,
      raw: JSON.stringify({ parameters: { manager_name: 'x'.repeat(400 * 1024) } }),
    });
    h.assertSafeError(r, 413);
    h.assertSafeError(
      await h.api('PUT', `/api/templates/${mine.id}/parameters`, {
        user: admin,
        raw: JSON.stringify({ fields: {}, pad: 'x'.repeat(400 * 1024) }),
      }),
      413,
    );
  });
});
