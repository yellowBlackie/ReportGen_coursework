// Наскрізна перевірка трьох способів створення звіту через API: HTML-імпорт, DOCX-імпорт, конструктор.
// PDF отримується з POST /api/templates/:id/pdf і аналізується за вмістом і геометрією.
// Працює тільки з окремою тестовою БД і реальним Chrome.
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, chromeAvailable } from './support/harness.js';
import { inspectPdf, textBounds, isBold, isItalic, findItem, findItems } from './support/pdfInspect.js';
import { buildDocx, solidPng } from './support/docx.js';

const h = await createHarness();
const skip = h.skip || (chromeAvailable() ? false : 'Chrome недоступний');
const MARGIN = 18;
const PARAMS = { parameters: { date_from: '2026-10-01', date_to: '2026-10-31' } };

function assertLayout(pdf) {
  for (const p of pdf.pages) {
    assert.ok(Math.abs(p.width - 210) < 0.5 && Math.abs(p.height - 297) < 0.5, 'A4');
    const b = textBounds(p);
    assert.ok(b, `порожня сторінка ${p.number}`);
    assert.ok(
      b.left >= MARGIN - 0.3 && b.right <= 210 - MARGIN + 0.3 && b.bottom <= 297 - MARGIN + 0.3,
      `поля сторінки ${p.number}: ${JSON.stringify(b)}`,
    );
  }
}

describe('Звіти через API: HTML, DOCX, конструктор → реальний PDF', { skip }, () => {
  let admin,
    user,
    n = 0;
  before(() => h.start());
  after(() => h.stop());
  beforeEach(async () => {
    await h.resetDb();
    admin = await h.createUser(`admin${n}@t.test`, { role: 'admin' });
    user = await h.createUser(`user${n++}@t.test`);
    // 40 продажів за жовтень (з кирилицею та спецсимволами) + записи поза періодом, які не мають потрапити у звіт.
    const values = [];
    for (let i = 1; i <= 40; i++)
      values.push(
        `('SF-${String(i).padStart(3, '0')}','ТОВ «Ґрунт & Єдність» №${i}','${i % 2 ? 'Опт' : 'Роздріб'}',${i * 100}.25,'2026-10-${String((i % 28) + 1).padStart(2, '0')}')`,
      );
    values.push("('OUT-1','Поза періодом','Опт',999999,'2026-09-15')");
    await h.query(
      `INSERT INTO sales(document_no,customer,department,amount,sold_at) VALUES ${values.join(',')}`,
    );
  });
  const upload = (content, filename) => {
    const f = new FormData();
    f.append('name', 'Імпортований звіт');
    f.append('file', new Blob([content]), filename);
    return h.api('POST', '/api/templates/upload', { user: admin, body: f });
  };
  const publish = id => h.api('PUT', `/api/templates/${id}`, { user: admin, body: { is_published: true } });
  async function pdfFor(id, as = user) {
    const r = await h.api('POST', `/api/templates/${id}/pdf`, { user: as, body: PARAMS });
    assert.equal(r.status, 200, r.text.slice(0, 200));
    assert.equal(r.headers.get('content-type'), 'application/pdf');
    return inspectPdf(r.buffer);
  }

  test('конструктор: заголовок, змінні періоду, таблиця з усіма рядками періоду, підсумок', async () => {
    const blocks = [
      { type: 'heading', content: 'Продажі за період' },
      { type: 'text', content: 'Період: {{period_start}} — {{period_end}}\nСформовано: {{user}}' },
      {
        type: 'table',
        columns: [
          { key: 'document_no', label: 'Документ' },
          { key: 'customer', label: 'Клієнт' },
          { key: 'department', label: 'Відділ' },
          { key: 'amount', label: 'Сума' },
        ],
      },
      { type: 'variable', content: 'grand_total', label: 'Загалом' },
      { type: 'variable', content: 'row_count', label: 'Рядків' },
    ];
    const c = await h.api('POST', '/api/templates', {
      user: admin,
      body: { name: 'Звіт конструктора', blocks, is_published: true },
    });
    assert.equal(c.status, 201, c.text);
    const pdf = await pdfFor(c.json.template.id);
    assertLayout(pdf);
    assert.ok(isBold(findItem(pdf, /^Звіт конструктора$/)));
    assert.match(pdf.text, /Період: 01.10.2026 — 31.10.2026/);
    assert.match(pdf.text, new RegExp(`Сформовано: ${user.email.replace('.', '\\.')}`));
    assert.equal(findItems(pdf, /^SF-\d{3}$/).length, 40, 'усі 40 рядків періоду');
    assert.ok(!pdf.text.includes('OUT-1'), 'рядок поза періодом не потрапив у звіт');
    assert.ok(pdf.text.includes('ТОВ «Ґрунт & Єдність» №7'));
    const total = Array.from({ length: 40 }, (_, i) => (i + 1) * 100 + 0.25)
      .reduce((a, b) => a + b, 0)
      .toFixed(2); // 82010.00
    assert.match(pdf.text, new RegExp(`Загалом:\\s*${total.replace('.', '\\.')}`));
    assert.match(pdf.text, /Рядків:\s*40/);
    if (pdf.pageCount > 1)
      for (const p of pdf.pages)
        assert.equal(p.items.filter(i => i.str === 'Документ').length, 1, `шапка на сторінці ${p.number}`);
  });

  test('HTML-імпорт: форматування автора зберігається в PDF, змінні підставляються', async () => {
    const html = `<h2 style="text-align:center">Акт звірки</h2><p style="text-align:right"><em>Період: {{period_start}} — {{period_end}}</em></p>
<p><strong>Підсумок:</strong> <span style="font-weight:bold">{{grand_total}}</span> грн</p>
<table><thead><tr><th>№</th><th>Клієнт</th><th style="text-align:right">Сума</th></tr></thead><tbody>{{#each rows}}<tr><td>{{document_no}}</td><td>{{customer}}</td><td style="text-align:right">{{amount}}</td></tr>{{/each}}</tbody></table>
<p style="break-before:page">Підпис: ____________</p>`;
    const u = await upload(Buffer.from(html), 'act.html');
    assert.equal(u.status, 201, u.text);
    assert.deepEqual(u.json.template.variables, [
      'period_start',
      'period_end',
      'grand_total',
      'document_no',
      'customer',
      'amount',
    ]);
    await publish(u.json.template.id);
    const pdf = await pdfFor(u.json.template.id);
    assertLayout(pdf);
    const title = findItem(pdf, /^Акт звірки$/);
    assert.ok(Math.abs(title.x + title.width / 2 - 105) < 1, 'заголовок по центру');
    const period = findItem(pdf, /^Період: 01.10.2026 — 31.10.2026$/);
    assert.ok(isItalic(period));
    assert.ok(Math.abs(period.x + period.width - (210 - MARGIN)) < 0.6, 'праворуч');
    assert.ok(isBold(findItem(pdf, /^\d+\.\d{2}$/)), 'сума жирним через style');
    const amount = findItem(pdf, /^4000\.25$/);
    assert.ok(amount.x + amount.width > 210 - MARGIN - 3, 'сума в клітинці вирівняна праворуч');
    assert.equal(findItems(pdf, /^SF-\d{3}$/).length, 40);
    const sign = findItem(pdf, /^Підпис:/);
    assert.equal(sign.page, pdf.pageCount, 'розрив сторінки перед підписом');
    assert.ok(sign.page >= 2);
  });

  test('DOCX-імпорт: вирівнювання, стилі, таблиця, зображення, розрив сторінки; попередній перегляд містить те саме', async () => {
    const docx = await buildDocx([
      { style: 'Heading1', align: 'center', runs: ['Довідка про продажі'] },
      { align: 'right', runs: [{ text: 'Відділ: ', bold: true }, '{{department}}'] },
      {
        runs: [
          'Загальна сума: ',
          { text: '{{grand_total}}', bold: true, italic: true },
          ' грн за період {{period_start}} — {{period_end}}.',
        ],
      },
      { list: 'number', runs: ['Перевірено бухгалтерією'] },
      { list: 'number', runs: ['Погоджено керівником'] },
      {
        table: {
          header: true,
          rows: [
            [
              { text: 'Показник', bold: true },
              { text: 'Значення', bold: true },
            ],
            ['Кількість записів', { text: '{{row_count}}', align: 'right' }],
          ],
        },
      },
      { runs: [{ image: solidPng(80, 40), alt: 'Печатка' }] },
      { runs: [{ pageBreak: true }] },
      { style: 'Heading2', runs: ['Додаток'] },
      { runs: ['Сформовано автоматично {{date}}.'] },
    ]);
    const u = await upload(docx, 'dovidka.docx');
    assert.equal(u.status, 201, u.text);
    assert.equal(u.json.template.source_type, 'docx');
    const id = u.json.template.id;
    // Адміністратор (власник) генерує ще не опублікований шаблон.
    const pdf = await pdfFor(id, admin);
    assertLayout(pdf);
    assert.equal(pdf.pageCount, 2);
    const h1 = findItem(pdf, /^Довідка про продажі$/);
    assert.ok(isBold(h1));
    assert.ok(Math.abs(h1.x + h1.width / 2 - 105) < 1);
    const dept = findItems(pdf, /Відділ:|Усі підрозділи/);
    assert.ok(Math.abs(Math.max(...dept.map(i => i.x + i.width)) - (210 - MARGIN)) < 0.6, 'абзац праворуч');
    const total = findItem(pdf, /^\d+\.\d{2}$/);
    assert.ok(isBold(total) && isItalic(total), 'жирний курсив у DOCX');
    assert.match(pdf.text, /Перевірено бухгалтерією/);
    assert.match(pdf.text, /Кількість записів\s*40/);
    assert.equal(pdf.pages[0].images, 1);
    assert.equal(findItem(pdf, /^Додаток$/).page, 2);
    // Попередній перегляд — той самий HTML-документ, що йде в PDF.
    const p = await h.api('POST', `/api/templates/${id}/preview`, { user: admin, body: PARAMS });
    assert.equal(p.status, 200);
    assert.match(p.json.html, /<h1 style="text-align:center">Довідка про продажі<\/h1>/);
    assert.match(p.json.html, /<div style="break-before:page"><\/div>/);
    assert.match(p.json.html, /@page\{size:A4;margin:18mm\}/);
  });
  test('«Сторінки PDF» (/pdf-preview): той самий PDF, що й для завантаження, inline, без запису в історію; доступ перевіряється', async () => {
    const c = await h.api('POST', '/api/templates', {
      user: admin,
      body: {
        name: 'Перегляд сторінок',
        blocks: [
          { type: 'heading', content: 'Заголовок' },
          {
            type: 'table',
            columns: [
              { key: 'document_no', label: 'Документ' },
              { key: 'amount', label: 'Сума' },
            ],
          },
        ],
        is_published: false,
      },
    });
    const id = c.json.template.id;
    const r = await h.api('POST', `/api/templates/${id}/pdf-preview`, { user: admin, body: PARAMS });
    assert.equal(r.status, 200, r.text.slice(0, 200));
    assert.equal(r.headers.get('content-type'), 'application/pdf');
    assert.match(r.headers.get('content-disposition'), /^inline;/);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    const preview = await inspectPdf(r.buffer);
    const download = await pdfFor(id, admin);
    assert.equal(preview.pageCount, download.pageCount);
    assert.equal(preview.text, download.text, 'вміст сторінок збігається з PDF для завантаження');
    assert.equal(
      (await h.query('SELECT count(*)::int n FROM reports')).rows[0].n,
      1,
      'в історії лише завантажений PDF',
    );
    // Чужий неопублікований шаблон — 404, без сесії — 401, некоректні параметри — 400 (без запуску Chrome).
    h.assertSafeError(await h.api('POST', `/api/templates/${id}/pdf-preview`, { user, body: PARAMS }), 404);
    h.assertSafeError(await h.api('POST', `/api/templates/${id}/pdf-preview`, { body: PARAMS }), 401);
    h.assertSafeError(
      await h.api('POST', `/api/templates/${id}/pdf-preview`, {
        user: admin,
        body: { parameters: { date_from: '2026-13-01' } },
      }),
      400,
    );
    h.assertSafeError(
      await h.api('POST', '/api/templates/not-a-uuid/pdf-preview', { user: admin, body: PARAMS }),
      400,
    );
  });

  test('назва шаблону не дублюється, якщо шаблон починається таким самим заголовком; період — ДД.ММ.РРРР', async () => {
    const c = await h.api('POST', '/api/templates', {
      user: admin,
      body: {
        name: 'Звіт про продажі',
        blocks: [
          { type: 'heading', content: 'Звіт про продажі' },
          { type: 'text', content: 'Період: {{period_start}} — {{period_end}}' },
        ],
        is_published: true,
      },
    });
    assert.equal(c.status, 201, c.text);
    const pdf = await pdfFor(c.json.template.id);
    assert.equal(findItems(pdf, /^Звіт про продажі$/).length, 1, 'назва показана один раз');
    assert.ok(findItem(pdf, /^Період: 01\.10\.2026 — 31\.10\.2026$/), 'період у форматі ДД.ММ.РРРР');
    // Збережені параметри історії лишаються в ISO (машинний формат).
    const { rows } = await h.query('SELECT parameters FROM reports WHERE template_id=$1', [
      c.json.template.id,
    ]);
    assert.equal(rows[0].parameters.date_from, '2026-10-01');
  });

  test('HTML-перегляд містить той самий документ, що й PDF, плюс лише скрипт вирівнювання таблиць', async () => {
    const c = await h.api('POST', '/api/templates', {
      user: admin,
      body: {
        name: 'Порівняння',
        blocks: [{ type: 'text', content: 'Період {{period_start}}' }],
        is_published: true,
      },
    });
    const p = await h.api('POST', `/api/templates/${c.json.template.id}/preview`, { user, body: PARAMS });
    assert.equal(p.status, 200);
    const { documentHtml, PREVIEW_SCRIPT_HASH } = await import('../src/template.js');
    assert.ok(p.json.html.includes(`script-src ${PREVIEW_SCRIPT_HASH}`));
    const withoutScript = p.json.html
      .replace(/<script>[\s\S]*?<\/script>/, '')
      .replace(`; script-src ${PREVIEW_SCRIPT_HASH}`, '');
    assert.equal(
      withoutScript,
      documentHtml('<p>Період 01.10.2026</p>', 'Порівняння'),
      'без скрипту — ідентичний PDF-документ',
    );
  });
});
