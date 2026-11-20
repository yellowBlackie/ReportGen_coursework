// Форматування РЕАЛЬНИХ PDF (Chrome + аналіз через pdfjs): розмір сторінки, поля, перенесення таблиць,
// повтор шапки, цілісність рядків, шрифти (жирний/курсив), вирівнювання, відступи, інтервали, списки,
// зображення, розриви сторінок, кирилиця та спецсимволи. БД не використовується.
// PDF_VISUAL_DIR=<каталог> — додатково зберегти PDF і PNG сторінок для візуальної перевірки.
import 'dotenv/config';
import { describe, test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createPdfRenderer } from '../src/pdf.js';
import { blocksToHtml, renderTemplate, documentHtml } from '../src/template.js';
import { sanitizeTemplateHtml, docxToHtml } from '../src/importer.js';
import {
  inspectPdf,
  textBounds,
  isBold,
  isItalic,
  findItem,
  findItems,
  compactText,
} from './support/pdfInspect.js';
import { buildDocx, solidPng } from './support/docx.js';
import { chromeAvailable } from './support/harness.js';

const skip = chromeAvailable()
  ? false
  : 'Chrome недоступний: не задано або не знайдено PUPPETEER_EXECUTABLE_PATH';
const VISUAL = process.env.PDF_VISUAL_DIR;
const renderer = skip
  ? null
  : createPdfRenderer({ maxConcurrent: 2, maxQueue: 20, queueTimeoutMs: 120000, renderTimeoutMs: 60000 });
const MARGIN = 18,
  PX = 25.4 / 96; // поля сторінки, мм; 1 CSS px у мм
const near = (actual, expected, tol, msg) =>
  assert.ok(
    Math.abs(actual - expected) <= tol,
    `${msg}: ${actual.toFixed(2)} ≉ ${expected.toFixed(2)} (±${tol})`,
  );

async function makePdf(name, inner, data = {}, { title = 'Звіт', notice = '' } = {}) {
  const html = documentHtml(renderTemplate(inner, data), title, notice);
  const pdf = await inspectPdf(await renderer.toPdf(html), { render: Boolean(VISUAL) });
  if (VISUAL) {
    mkdirSync(VISUAL, { recursive: true });
    for (const p of pdf.pages) writeFileSync(path.join(VISUAL, `${name}-p${p.number}.png`), p.png);
  }
  return pdf;
}
// Кожна сторінка — A4, увесь текст у межах полів, порожніх сторінок немає.
function assertPageLayout(pdf) {
  for (const p of pdf.pages) {
    near(p.width, 210, 0.5, `ширина сторінки ${p.number}`);
    near(p.height, 297, 0.5, `висота сторінки ${p.number}`);
    const b = textBounds(p);
    assert.ok(b, `сторінка ${p.number} порожня`);
    assert.ok(b.left >= MARGIN - 0.3, `ліве поле сторінки ${p.number}: ${b.left.toFixed(2)} мм`);
    assert.ok(
      b.right <= 210 - MARGIN + 0.3,
      `текст виходить за праве поле на сторінці ${p.number}: ${b.right.toFixed(2)} мм`,
    );
    assert.ok(b.top >= MARGIN - 1, `верхнє поле сторінки ${p.number}: ${b.top.toFixed(2)} мм`);
    assert.ok(b.bottom <= 297 - MARGIN + 0.3, `нижнє поле сторінки ${p.number}: ${b.bottom.toFixed(2)} мм`);
  }
}
const lineYs = items => [...new Set(items.map(i => Math.round(i.y * 10) / 10))].sort((a, b) => a - b);
const gaps = ys => ys.slice(1).map((y, i) => y - ys[i]);

const LONG_WORD = 'Найдовшеслово' + 'БезПробілів'.repeat(14);
const rows = n =>
  Array.from({ length: n }, (_, i) => ({
    document_no: 'SF-' + String(i + 1).padStart(4, '0'),
    customer:
      i === 3
        ? LONG_WORD
        : i % 7 === 0
          ? 'Товариство з обмеженою відповідальністю «Довга назва клієнта для перевірки перенесення» №' + i
          : 'ТОВ Весна ' + i,
    department: 'Опт',
    sold_at: '11.10.2026',
    amount: 1000 + i + '.50',
  }));
const reportData = n => ({
  rows: rows(n),
  grand_total: '777777.77',
  row_count: n,
  period_start: '2026-10-01',
  period_end: '2026-11-30',
  department: 'Опт',
  date: '17.11.2026',
  user: 'admin@test',
});
const SALES_BLOCKS = [
  { type: 'heading', content: 'Звіт про продажі' },
  { type: 'text', content: 'Період: {{period_start}} — {{period_end}}' },
  { type: 'variable', content: 'department', label: 'Відділ' },
  {
    type: 'table',
    columns: [
      { key: 'document_no', label: 'Документ' },
      { key: 'customer', label: 'Клієнт' },
      { key: 'amount', label: 'Сума, грн' },
      { key: 'sold_at', label: 'Дата' },
    ],
  },
  { type: 'variable', content: 'grand_total', label: 'Загалом, грн' },
];

describe('Форматування реальних PDF', { skip }, () => {
  after(() => {});

  test('конструктор: 500 рядків — A4, поля, шапка таблиці на кожній сторінці, жоден рядок не втрачено й не розрізано', async () => {
    const pdf = await makePdf('builder-500', blocksToHtml(SALES_BLOCKS), reportData(500));
    assert.ok(pdf.pageCount >= 10, `сторінок: ${pdf.pageCount}`);
    assertPageLayout(pdf);
    for (const p of pdf.pages)
      assert.equal(
        p.items.filter(i => i.str === 'Документ').length,
        1,
        `шапка таблиці на сторінці ${p.number}`,
      );
    const docs = findItems(pdf, /^SF-\d{4}$/);
    assert.equal(docs.length, 500, 'кожен рядок присутній рівно один раз');
    assert.deepEqual(
      docs.map(d => d.str),
      rows(500).map(r => r.document_no),
      'порядок рядків збережено',
    );
    for (const [i, d] of docs.entries()) {
      const amount = findItems(pdf, new RegExp(`^${1000 + i}\\.50$`))[0];
      assert.ok(
        amount && amount.page === d.page && Math.abs(amount.y - d.y) < 1,
        `рядок ${d.str} розрізано між сторінками або зміщено`,
      );
    }
    assert.ok(compactText(pdf).includes(LONG_WORD), 'довге слово в клітинці відображено повністю');
    const last = pdf.pages.at(-1);
    assert.match(last.text, /Загалом, грн:\s*777777\.77/);
    assert.match(pdf.pages[0].text, /Період: 2026-10-01 — 2026-11-30/);
  });

  test('широка таблиця (12 колонок, довгі значення) вміщується по ширині без обрізання', async () => {
    const cols = Array.from({ length: 12 }, (_, i) => ({
      key: i % 2 ? 'customer' : 'document_no',
      label: 'К' + (i + 1),
    }));
    const pdf = await makePdf(
      'builder-wide',
      blocksToHtml([{ type: 'table', columns: cols }]),
      reportData(5),
    );
    // Рядки з дуже довгими значеннями стають високими, тому таблиця може продовжитися на наступній сторінці.
    assertPageLayout(pdf);
    for (const p of pdf.pages)
      for (let i = 1; i <= 12; i++)
        assert.ok(
          p.items.some(it => it.str === `К${i}`),
          `колонка К${i} на сторінці ${p.number}`,
        );
    assert.equal(
      findItems(pdf, /^SF-?$/).length + findItems(pdf, /^SF-\d{4}$/).length,
      30,
      'усі 30 клітинок з номерами документів присутні',
    );
    assert.ok(compactText(pdf).includes(LONG_WORD));
  });

  test('звичайна таблиця, що вміщується, не змінює розкладку (без примусового перенесення слів)', async () => {
    const pdf = await makePdf('builder-normal', blocksToHtml(SALES_BLOCKS), reportData(3));
    for (const d of ['SF-0001', 'SF-0002', 'SF-0003'])
      assert.ok(findItem(pdf, new RegExp(`^${d}$`)), `${d} не розірвано`);
    assert.ok(findItem(pdf, /^Документ$/));
  });

  describe('HTML-шаблон з різним форматуванням (через санітизатор імпорту)', () => {
    const png = solidPng(120, 40).toString('base64');
    const template = sanitizeTemplateHtml(`<h1 style="text-align:center">Акт № {{department}}</h1>
<p style="text-align:right;font-style:italic">Дата: {{date}}</p>
<p><strong>Жирний</strong>, <em>курсив</em>, <u>підкреслений</u>, <span style="font-weight:bold">ЖирнийСтиль</span>, <span style="font-style:italic">КурсивСтиль</span>, <strong><em>ЖирнийКурсив</em></strong>, H<sub>2</sub>O.</p>
<p style="line-height:2">${'ПП '.repeat(120)}</p>
<p>${'ЗЗ '.repeat(120)}</p>
<p style="margin-left:40px;text-indent:20px">${'ВВ '.repeat(120)}</p>
<p>Літери: ҐґЄєІіЇї; апострофи: п'ять, м’ята; символи: &amp; &lt;тег&gt; "лапки" «ялинки» № € ₴ ° ± × — –.</p>
<p>${LONG_WORD}</p>
<p>https://example.com/дуже/довгий/шлях/${'segment/'.repeat(30)}</p>
<ul><li>Пункт1<ul><li>Вкладений</li></ul></li><li>Пункт2</li></ul>
<ol><li>Перший</li><li>Другий</li></ol>
<table><tr><th colspan="2">Обʼєднаний заголовок</th></tr><tr><td>A1</td><td style="text-align:right">B1</td></tr></table>
<p><img src="data:image/png;base64,${png}" alt="logo"></p>
<div style="page-break-before:always"><h2>Нова сторінка</h2><p>Текст другої сторінки</p></div>`);
    let pdf;
    test('сторінки, поля, розрив сторінки', async () => {
      pdf = await makePdf('html-format', template, reportData(1));
      assert.equal(pdf.pageCount, 2, 'примусовий розрив створює рівно 2 сторінки');
      assertPageLayout(pdf);
      assert.equal(findItem(pdf, /^Нова сторінка$/).page, 2);
      assert.equal(findItem(pdf, /^Обʼєднаний заголовок$/).page, 1);
    });
    test('жирний і курсив (тегами й через style) відображаються відповідними шрифтами', () => {
      for (const w of ['Жирний', 'ЖирнийСтиль']) assert.ok(isBold(findItem(pdf, new RegExp(`^${w}$`))), w);
      for (const w of ['курсив', 'КурсивСтиль']) assert.ok(isItalic(findItem(pdf, new RegExp(`^${w}$`))), w);
      const bi = findItem(pdf, /^ЖирнийКурсив$/);
      assert.ok(isBold(bi) && isItalic(bi), 'жирний курсив: ' + bi.font);
      assert.ok(!isBold(findItem(pdf, /^курсив$/)), 'звичайний текст не жирний');
    });
    test('вирівнювання: по центру і праворуч', () => {
      const h = findItem(pdf, /^Акт № Опт$/);
      near(h.x + h.width / 2, 105, 1, 'центр заголовка');
      const d = findItem(pdf, /^Дата: 17\.11\.2026$/);
      near(d.x + d.width, 210 - MARGIN, 0.6, 'правий край дати');
      assert.ok(isItalic(d));
      const b1 = findItem(pdf, /^B1$/);
      assert.ok(b1.x + b1.width > 210 - MARGIN - 3, 'B1 вирівняно праворуч у клітинці');
    });
    test('міжрядковий інтервал і відступи абзаців', () => {
      const dbl = gaps(lineYs(findItems(pdf, /ПП/))),
        norm = gaps(lineYs(findItems(pdf, /ЗЗ/)));
      assert.ok(dbl.length >= 2 && norm.length >= 2);
      for (const g of dbl) near(g, 24 * PX, 0.25, 'line-height:2 (24px)');
      for (const g of norm) near(g, 12 * 1.55 * PX, 0.25, 'базовий інтервал 1.55');
      const ind = findItems(pdf, /ВВ/),
        ys = lineYs(ind);
      const firstX = Math.min(...ind.filter(i => Math.abs(i.y - ys[0]) < 0.2).map(i => i.x));
      const otherX = Math.min(...ind.filter(i => Math.abs(i.y - ys[1]) < 0.2).map(i => i.x));
      near(otherX, MARGIN + 40 * PX, 0.4, 'відступ зліва 40px');
      near(firstX, MARGIN + 60 * PX, 0.4, 'відступ першого рядка 20px');
    });
    test('кирилиця, апострофи та спецсимволи; довге слово й URL не обрізано', () => {
      for (const s of [
        'ҐґЄєІіЇї',
        "п'ять",
        'м’ята',
        '&',
        '<тег>',
        '"лапки"',
        '«ялинки»',
        '№',
        '€',
        '₴',
        '°',
        '±',
        '×',
        '—',
        '–',
      ])
        assert.ok(pdf.text.includes(s), s);
      assert.ok(compactText(pdf).includes(LONG_WORD));
      assert.ok(compactText(pdf).includes('segment/'.repeat(30)));
    });
    test("списки (вкладеність), таблиця з об'єднаною клітинкою, зображення", () => {
      const p1 = findItem(pdf, /^Пункт1$/),
        nested = findItem(pdf, /^Вкладений$/);
      assert.ok(nested.x > p1.x + 5, 'вкладений пункт зсунуто вправо');
      assert.ok(findItem(pdf, /^Перший$/) && findItem(pdf, /^Другий$/));
      const th = findItem(pdf, /^Обʼєднаний заголовок$/),
        a1 = findItem(pdf, /^A1$/);
      near(th.x, a1.x, 0.5, 'обʼєднана клітинка починається з першої колонки');
      assert.equal(pdf.pages[0].images, 1, 'зображення на першій сторінці');
    });
  });

  test('DOCX (через mammoth): заголовки, вирівнювання, відступ, шрифти, списки, таблиця, зображення, розрив сторінки', async () => {
    const html = sanitizeTemplateHtml(
      await docxToHtml(
        await buildDocx([
          { style: 'Title', runs: ['Титул документа'] },
          { style: 'Heading1', align: 'center', runs: ['Заголовок по центру'] },
          {
            runs: [
              { text: 'Жирний', bold: true },
              ' ',
              { text: 'курсив', italic: true },
              ' ',
              { text: 'підкреслений', underline: true },
            ],
          },
          { align: 'right', runs: ['Праворуч: {{date}}'] },
          { align: 'both', indentTwips: 720, runs: ['Відступ. '.repeat(40)] },
          { list: 'bullet', runs: ['Маркер'] },
          { list: 'bullet', level: 1, runs: ['Вкладений'] },
          { list: 'number', runs: ['Номер'] },
          {
            table: {
              header: true,
              rows: [[{ text: 'Шапка таблиці', span: 2 }], ['A1', { text: 'B1', align: 'right' }]],
            },
          },
          { runs: [{ image: solidPng(60, 30), alt: 'logo' }] },
          { runs: [{ pageBreak: true }] },
          { style: 'Heading2', runs: ['Друга сторінка'] },
          { runs: ['Період {{period_start}} — {{period_end}}'] },
          { runs: [{ pageBreak: true }] },
        ]),
      ),
    );
    const pdf = await makePdf('docx-format', html, reportData(1));
    assert.equal(
      pdf.pageCount,
      2,
      'розрив сторінки в середині — нова сторінка, в кінці — без порожньої сторінки',
    );
    assertPageLayout(pdf);
    const h = findItem(pdf, /^Заголовок по центру$/);
    near(h.x + h.width / 2, 105, 1, 'центр заголовка');
    assert.ok(isBold(h));
    const r = findItem(pdf, /^Праворуч: 17\.11\.2026$/);
    near(r.x + r.width, 210 - MARGIN, 0.6, 'правий край');
    const ind = findItem(pdf, /^Відступ\./);
    near(ind.x, MARGIN + (36 * 25.4) / 72, 0.4, 'відступ 36pt');
    assert.ok(isBold(findItem(pdf, /^Жирний$/)));
    assert.ok(isItalic(findItem(pdf, /^курсив$/)));
    assert.ok(findItem(pdf, /^Вкладений$/).x > findItem(pdf, /^Маркер$/).x + 5);
    assert.ok(isBold(findItem(pdf, /^Шапка таблиці$/)), 'рядок заголовка таблиці — th');
    assert.equal(pdf.pages[0].images, 1);
    assert.equal(findItem(pdf, /^Друга сторінка$/).page, 2);
    assert.match(pdf.pages[1].text, /Період 2026-10-01 — 2026-11-30/);
  });

  test('підстановка змінних зі спецсимволами: текст виводиться буквально, HTML не виконується', async () => {
    const data = { ...reportData(1), department: '<b>Опт</b> & "Роздріб" «Схід» ґ', customer: 'x' };
    const pdf = await makePdf(
      'variables',
      blocksToHtml([
        { type: 'variable', content: 'department', label: 'Відділ' },
        { type: 'text', content: 'Користувач: {{user}}; невідома змінна: [{{missing}}]' },
      ]),
      data,
    );
    assert.ok(pdf.text.includes('<b>Опт</b> & "Роздріб" «Схід» ґ'));
    assert.ok(pdf.text.includes('Користувач: admin@test; невідома змінна: []'));
    assert.ok(!findItem(pdf, /^Опт$/), 'тег <b> не застосовано');
  });

  test('порожніх сторінок немає: розрив наприкінці HTML, кілька розривів поспіль у кінці, повідомлення про обмеження', async () => {
    for (const tail of [
      '<div style="page-break-after:always"></div>',
      '<p style="break-after:page">Кінець</p>',
      '<div style="break-before:page"></div>',
    ]) {
      const pdf = await makePdf('no-blank', sanitizeTemplateHtml('<p>Текст</p>' + tail), {});
      assert.equal(pdf.pageCount, 1, tail);
    }
    const pdf = await makePdf(
      'notice',
      '<p>Текст</p>',
      {},
      { notice: 'Увага: показано перші 500 з 900 записів.' },
    );
    assert.equal(pdf.pageCount, 1);
    assertPageLayout(pdf);
    assert.match(pdf.text, /Увага: показано перші 500 з 900 записів\./);
  });

  test('багатосторінковий текстовий документ: усі абзаци на місці, поля дотримано', async () => {
    const paragraphs = Array.from(
      { length: 60 },
      (_, i) =>
        `<h3>Розділ ${i + 1}</h3><p>${`Абзац ${i + 1}: український текст із ґ, є, ї та цифрами 1234,56 ₴. `.repeat(6)}</p>`,
    ).join('');
    const pdf = await makePdf('multipage', sanitizeTemplateHtml(paragraphs), {});
    assert.ok(pdf.pageCount >= 4, `сторінок: ${pdf.pageCount}`);
    assertPageLayout(pdf);
    for (let i = 1; i <= 60; i++) assert.ok(findItem(pdf, new RegExp(`^Розділ ${i}$`)), `Розділ ${i}`);
    // Заголовок розділу не залишається останнім рядком сторінки (break-after:avoid).
    for (const p of pdf.pages.slice(0, -1)) {
      const lastY = Math.max(...p.items.map(i => i.y));
      const heading = p.items.find(i => /^Розділ \d+$/.test(i.str) && Math.abs(i.y - lastY) < 0.5);
      assert.ok(!heading, `заголовок «${heading?.str}» відірвано від тексту внизу сторінки ${p.number}`);
    }
  });
});
