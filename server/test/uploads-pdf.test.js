// Імпорт HTML/DOCX (Multer 2) та звичайна генерація звітів за стандартних лімітів.
// Працює тільки з окремою тестовою БД.
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { createHarness, chromeAvailable } from './support/harness.js';

const h = await createHarness();

// Мінімальний коректний DOCX, зібраний у пам'яті.
async function makeDocx(paragraphs) {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
  );
  zip.file(
    '_rels/.rels',
    '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
  );
  const body = paragraphs.map(p => `<w:p><w:r><w:t xml:space="preserve">${p}</w:t></w:r></w:p>`).join('');
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`,
  );
  return zip.generateAsync({ type: 'nodebuffer' });
}
function form(content, filename, { name = 'Імпорт', field = 'file', extra } = {}) {
  const f = new FormData();
  if (name !== null) f.append('name', name);
  f.append(field, new Blob([content]), filename);
  if (extra) f.append(field, new Blob([extra]), 'second.html');
  return f;
}

describe('Імпорт шаблонів і стандартні ліміти', { skip: h.skip }, () => {
  let admin,
    user,
    n = 0;
  before(() => h.start());
  after(() => h.stop());
  beforeEach(async () => {
    await h.resetDb();
    admin = await h.createUser(`admin${n}@t.test`, { role: 'admin' });
    user = await h.createUser(`user${n++}@t.test`);
  });
  const upload = (body, as = admin) => h.api('POST', '/api/templates/upload', { user: as, body });

  describe('Завантаження файлів', () => {
    test('HTML: небезпечний вміст вирізано, змінні розпізнано', async () => {
      const html =
        '<h2>Акт {{date}}</h2><script>alert(1)</script><img src="http://evil.example/x" onerror="alert(2)"><p onclick="x()" style="color:#ff0000;background:url(http://evil.example)">Для {{user}}</p><link rel="prefetch" href="http://evil.example"><meta http-equiv="refresh" content="0;url=http://evil.example">';
      const r = await upload(form(Buffer.from(html), 'act.html'));
      assert.equal(r.status, 201, r.text);
      const t = r.json.template;
      assert.equal(t.source_type, 'html');
      assert.equal(t.is_published, false);
      assert.deepEqual(t.variables, ['date', 'user']);
      assert.doesNotMatch(t.content_html, /script|img|onerror|onclick|evil\.example|<link|<meta|url\(/i);
      assert.match(t.content_html, /style="color:#ff0000"/);
    });
    test('HTML з розширенням .htm приймається', async () => {
      assert.equal((await upload(form(Buffer.from('<p>{{date}}</p>'), 'a.HTM'))).status, 201);
    });
    test('DOCX: текст і змінні імпортуються', async () => {
      const docx = await makeDocx([
        'Звіт за період {{period_start}} — {{period_end}}',
        'Підрозділ: {{department}}',
      ]);
      const r = await upload(form(docx, 'report.docx'));
      assert.equal(r.status, 201, r.text);
      assert.equal(r.json.template.source_type, 'docx');
      assert.deepEqual(r.json.template.variables, ['period_start', 'period_end', 'department']);
      assert.match(r.json.template.content_html, /Підрозділ/);
    });
    test('імпортований шаблон рендериться в попередньому перегляді', async () => {
      const r = await upload(form(Buffer.from('<p>Сума: {{grand_total}}</p>'), 'sum.html'));
      const p = await h.api('POST', `/api/templates/${r.json.template.id}/preview`, {
        user: admin,
        body: {},
      });
      assert.equal(p.status, 200);
      assert.match(p.json.html, /Сума: 0\.00/);
    });
    test('файл понад 3 МБ відхиляється з 400', async () => {
      h.assertSafeError(await upload(form(Buffer.alloc(3 * 1024 * 1024 + 1, 'a'), 'big.html')), 400);
    });
    test('файл рівно 3 МБ приймається (межа ліміту)', async () => {
      const content = Buffer.alloc(3 * 1024 * 1024, 'a');
      content.write('<p>{{date}}</p>');
      assert.equal((await upload(form(content, 'limit.html'))).status, 201);
    });
    test('пошкоджений DOCX відхиляється з 400 без деталей', async () => {
      h.assertSafeError(await upload(form(Buffer.from('PK\u0003\u0004 зламаний архів'), 'broken.docx')), 400);
      h.assertSafeError(await upload(form(Buffer.from('просто текст'), 'text.docx')), 400);
    });
    test('DOCX без тексту відхиляється з 400', async () => {
      h.assertSafeError(await upload(form(await makeDocx([]), 'empty.docx')), 400);
    });
    test('непідтримувані формати відхиляються з 400', async () => {
      for (const name of [
        'report.pdf',
        'tool.exe',
        'report.docx.exe',
        'noextension',
        'image.svg',
        'page.html.js',
      ])
        h.assertSafeError(await upload(form(Buffer.from('<p>x</p>'), name)), 400);
    });
    test('некоректний multipart відхиляється з 400', async () => {
      for (const raw of [
        '--x\r\nContent-Disposition: form-data; name="file"; filename="a.html"\r\n\r\nabc',
        'без меж взагалі',
        '--x--',
      ])
        h.assertSafeError(
          await h.api('POST', '/api/templates/upload', {
            user: admin,
            raw,
            headers: { 'content-type': 'multipart/form-data; boundary=x' },
          }),
          400,
        );
      h.assertSafeError(
        await h.api('POST', '/api/templates/upload', {
          user: admin,
          raw: 'x',
          headers: { 'content-type': 'multipart/form-data' },
        }),
        400,
      );
    });
    test('два файли або неочікуване поле відхиляються з 400', async () => {
      h.assertSafeError(await upload(form(Buffer.from('<p>a</p>'), 'a.html', { extra: '<p>b</p>' })), 400);
      h.assertSafeError(await upload(form(Buffer.from('<p>a</p>'), 'a.html', { field: 'document' })), 400);
    });
    test('запит без файлу (JSON) відхиляється з 400', async () => {
      h.assertSafeError(
        await h.api('POST', '/api/templates/upload', { user: admin, body: { name: 'x' } }),
        400,
      );
    });
    test('доступ: користувач 403, неавторизований 401, заблокований адміністратор 401', async () => {
      const body = () => form(Buffer.from('<p>x</p>'), 'a.html');
      h.assertSafeError(await upload(body(), user), 403);
      h.assertSafeError(await h.api('POST', '/api/templates/upload', { body: body() }), 401);
      const blocked = await h.createUser('blocked-admin@t.test', { role: 'admin', blocked: true });
      h.assertSafeError(await upload(body(), blocked), 401);
      assert.equal((await h.query('SELECT count(*)::int n FROM templates')).rows[0].n, 0);
    });
  });

  describe('Стандартні ліміти не заважають звичайній роботі', () => {
    test('12 переглядів поспіль проходять успішно', async () => {
      const t = await h.createTemplate(admin, { published: true });
      for (let i = 0; i < 12; i++)
        assert.equal(
          (
            await h.api('POST', `/api/templates/${t.id}/preview`, {
              user,
              body: { parameters: { date_from: '2026-10-01' } },
            })
          ).status,
          200,
          `перегляд ${i + 1}`,
        );
    });
    test(
      'звичайна генерація PDF через API: 3 звіти поспіль, записи в історії',
      { skip: chromeAvailable() ? false : 'Chrome недоступний' },
      async () => {
        await h.query(
          "INSERT INTO sales(document_no,customer,department,amount,sold_at) VALUES('SF-1','ТОВ Весна','Опт',5250,'2026-10-11')",
        );
        const t = await h.createTemplate(admin, { published: true });
        for (let i = 0; i < 3; i++) {
          const r = await h.api('POST', `/api/templates/${t.id}/pdf`, {
            user,
            body: { parameters: { date_from: '2026-10-01', date_to: '2026-11-30' } },
          });
          assert.equal(r.status, 200, r.text.slice(0, 200));
          assert.equal(r.headers.get('content-type'), 'application/pdf');
          assert.match(
            r.headers.get('content-disposition'),
            /attachment; filename="report-\d{4}-\d{2}-\d{2}\.pdf"/,
          );
          assert.equal(r.buffer.subarray(0, 5).toString(), '%PDF-');
          assert.ok(r.buffer.length > 1000);
        }
        assert.equal(
          (await h.query('SELECT count(*)::int n FROM reports WHERE user_id=$1', [user.id])).rows[0].n,
          3,
        );
      },
    );
  });
});
