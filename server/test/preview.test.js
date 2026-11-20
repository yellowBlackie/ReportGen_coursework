// Попередній перегляд ↔ готовий PDF: однакова ширина вмісту, однакові переноси рядків, однакове рішення
// для широких таблиць; у перегляді виконується лише серверний скрипт, дозволений CSP за хешем.
// Перегляд відкривається в реальному Chrome так само, як у клієнті: аркуш завширшки A4 (210 мм) з увімкненими скриптами.
// БД не використовується.
import 'dotenv/config';
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import puppeteer from 'puppeteer-core';
import { createPdfRenderer } from '../src/pdf.js';
import {
  blocksToHtml,
  renderTemplate,
  documentHtml,
  FIT_TABLES_SCRIPT,
  PREVIEW_SCRIPT_HASH,
  REPORT_CSP,
} from '../src/template.js';
import { sanitizeTemplateHtml } from '../src/importer.js';
import { inspectPdf, findItem, findItems } from './support/pdfInspect.js';
import { chromeAvailable } from './support/harness.js';

const skip = chromeAvailable() ? false : 'Chrome недоступний';
const PX_TO_MM = 25.4 / 96,
  MARGIN = 18,
  CELL_PADDING_PX = 7;
const LONG = 'Найдовшеслово' + 'БезПробілів'.repeat(10);
const rows = n =>
  Array.from({ length: n }, (_, i) => ({
    document_no: 'SF-' + String(i + 1).padStart(4, '0'),
    customer: i === 1 ? LONG : 'ТОВ «Весна» ' + i,
    department: 'Опт',
    sold_at: '11.10.2026',
    amount: 1000 + i + '.50',
  }));
const wideTable = blocksToHtml([
  {
    type: 'table',
    columns: Array.from({ length: 12 }, (_, i) => ({
      key: i % 2 ? 'customer' : 'document_no',
      label: 'К' + (i + 1),
    })),
  },
]);
const normalTable = blocksToHtml([
  {
    type: 'table',
    columns: [
      { key: 'document_no', label: 'Документ' },
      { key: 'customer', label: 'Клієнт' },
      { key: 'amount', label: 'Сума' },
    ],
  },
]);
const paragraph = sanitizeTemplateHtml(
  `<p style="line-height:2">${'ПП '.repeat(150)}</p><p style="text-align:justify">${'Текст абзацу з переносами. '.repeat(30)}</p>`,
);

describe('Відповідність HTML-перегляду і PDF', () => {
  test('PDF-документ не містить скриптів; перегляд — лише один скрипт із правильним хешем у CSP', () => {
    const pdfHtml = documentHtml('<p>x</p>', 'Звіт');
    assert.ok(!/<script/i.test(pdfHtml));
    assert.ok(pdfHtml.includes(`content="${REPORT_CSP}"`));
    const preview = documentHtml('<p>x</p>', 'Звіт', '', { preview: true });
    const scripts = [...preview.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
    assert.equal(scripts.length, 1);
    assert.ok(scripts[0].includes(FIT_TABLES_SCRIPT));
    const hash = "'sha256-" + createHash('sha256').update(scripts[0]).digest('base64') + "'";
    assert.equal(hash, PREVIEW_SCRIPT_HASH);
    assert.ok(
      preview.includes(`content="${REPORT_CSP}; script-src ${hash}"`),
      'інших джерел скриптів CSP не дозволяє',
    );
  });
});

describe('Перегляд у реальному Chrome відповідає PDF', { skip }, () => {
  let browser, page;
  const renderer = skip
    ? null
    : createPdfRenderer({ maxConcurrent: 1, maxQueue: 10, queueTimeoutMs: 60000, renderTimeoutMs: 60000 });
  before(async () => {
    browser = await puppeteer.launch({
      executablePath: process.env.PUPPETEER_EXECUTABLE_PATH,
      headless: true,
      args: ['--proxy-server=127.0.0.1:9', '--proxy-bypass-list=<-loopback>'],
    });
    page = await browser.newPage();
  });
  after(async () => {
    await browser?.close();
  });
  // Як в iframe клієнта: ширина 210 мм, екранні стилі, скрипти дозволені (лише ті, що пропускає CSP).
  async function openPreview(inner, data = {}) {
    await page.setViewport({ width: Math.round((210 / 25.4) * 96), height: 1100 });
    await page.setContent(documentHtml(renderTemplate(inner, data), 'Звіт', '', { preview: true }), {
      waitUntil: 'load',
    });
    return page;
  }
  const pdfOf = async (inner, data = {}) =>
    inspectPdf(await renderer.toPdf(documentHtml(renderTemplate(inner, data), 'Звіт')));

  test('ширина вмісту аркуша перегляду дорівнює ширині вмісту сторінки PDF (174 мм)', async () => {
    await openPreview('<p>x</p>');
    const w = await page.evaluate(() => {
      const b = document.body,
        s = getComputedStyle(b);
      return b.getBoundingClientRect().width - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight);
    });
    assert.ok(Math.abs(w * PX_TO_MM - 174) < 0.3, `ширина вмісту ${(w * PX_TO_MM).toFixed(2)} мм`);
  });

  test('широка таблиця: у перегляді й у PDF однакове рішення (rg-fit) і ті самі позиції колонок', async () => {
    const data = { rows: rows(4) };
    await openPreview(wideTable, data);
    const preview = await page.evaluate(() => {
      const b = document.body,
        s = getComputedStyle(b),
        left = b.getBoundingClientRect().left + parseFloat(s.paddingLeft),
        t = document.querySelector('table');
      return {
        fit: t.classList.contains('rg-fit'),
        right: t.getBoundingClientRect().right - left,
        headers: [...t.querySelectorAll('th')].map(th => th.getBoundingClientRect().left - left),
      };
    });
    assert.equal(preview.fit, true, 'скрипт перегляду позначив широку таблицю');
    assert.ok(preview.right * PX_TO_MM <= 174.3, 'таблиця в перегляді вміщується по ширині');
    const pdf = await pdfOf(wideTable, data);
    for (let i = 0; i < 12; i++) {
      const item = findItem(pdf, new RegExp(`^К${i + 1}$`));
      const previewX = (preview.headers[i] + CELL_PADDING_PX) * PX_TO_MM + MARGIN;
      assert.ok(
        Math.abs(item.x - previewX) < 0.6,
        `колонка К${i + 1}: PDF ${item.x.toFixed(2)} мм, перегляд ${previewX.toFixed(2)} мм`,
      );
    }
  });

  test('звичайна таблиця: ні перегляд, ні PDF не змінюють її розкладку', async () => {
    const data = { rows: rows(3).map(r => ({ ...r, customer: 'ТОВ Весна' })) };
    await openPreview(normalTable, data);
    const preview = await page.evaluate(() => {
      const b = document.body,
        left = b.getBoundingClientRect().left + parseFloat(getComputedStyle(b).paddingLeft);
      const t = document.querySelector('table');
      return {
        fit: t.classList.contains('rg-fit'),
        headers: [...t.querySelectorAll('th')].map(th => th.getBoundingClientRect().left - left),
      };
    });
    assert.equal(preview.fit, false);
    const pdf = await pdfOf(normalTable, data);
    for (const [i, label] of ['Документ', 'Клієнт', 'Сума'].entries()) {
      const x = (preview.headers[i] + CELL_PADDING_PX) * PX_TO_MM + MARGIN;
      assert.ok(Math.abs(findItem(pdf, new RegExp(`^${label}$`)).x - x) < 0.6, label);
    }
  });

  test('переноси рядків в абзацах однакові: кількість рядків у перегляді = у PDF', async () => {
    await openPreview(paragraph);
    const previewLines = await page.evaluate(() =>
      [...document.querySelectorAll('p')].map(p => {
        const r = document.createRange();
        r.selectNodeContents(p);
        return new Set([...r.getClientRects()].map(c => Math.round(c.top))).size;
      }),
    );
    const pdf = await pdfOf(paragraph);
    const pdfLines = re => new Set(findItems(pdf, re).map(i => Math.round(i.y * 10))).size;
    assert.deepEqual([pdfLines(/ПП/), pdfLines(/Текст|абзацу|переносами/)], previewLines);
  });

  test('у перегляді не виконується жоден скрипт, крім дозволеного (навіть якщо він потрапив у HTML в обхід санітизатора)', async () => {
    const msgs = [];
    page.on('console', m => msgs.push(m.text()));
    await openPreview(
      '<p>x</p><script>document.title="ВИКОНАНО"</script><img src="data:image/png;base64,AA" onerror="document.title=\'onerror\'">',
    );
    assert.equal(await page.title(), 'Звіт');
    assert.ok(
      msgs.some(m => /Content Security Policy/i.test(m)),
      'CSP заблокувала сторонній скрипт',
    );
  });

  test('примусові розриви сторінок позначені в перегляді без зміни розкладки; у PDF позначки немає', async () => {
    const inner = sanitizeTemplateHtml('<p>Перша</p><div style="break-before:page"><p>Друга</p></div>');
    await openPreview(inner);
    const r = await page.evaluate(() => {
      const d = document.querySelector('div[style]');
      const before = getComputedStyle(d, '::before');
      return { content: before.content, position: before.position, border: before.borderTopStyle };
    });
    assert.deepEqual(r, { content: '"Розрив сторінки"', position: 'absolute', border: 'dashed' });
    const pdf = await pdfOf(inner);
    assert.equal(pdf.pageCount, 2);
    assert.ok(!pdf.text.includes('Розрив сторінки'));
  });
});
