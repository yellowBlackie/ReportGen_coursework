// Аркуш попереднього перегляду (A4 у iframe) за видимих смуг прокручування (Windows): вертикальна смуга довгого
// документа не повинна спричиняти горизонтальну. Puppeteer за замовчуванням ховає смуги (--hide-scrollbars),
// тому браузер запускається без цього прапорця. БД не використовується.
import 'dotenv/config';
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import puppeteer from 'puppeteer-core';
import { documentHtml, blocksToHtml, renderTemplate } from '../src/template.js';
import { chromeAvailable } from './support/harness.js';

const skip = chromeAvailable() ? false : 'Chrome недоступний';
const A4_WIDTH_PX = (210 / 25.4) * 96;

describe('Аркуш попереднього перегляду: без горизонтальної прокрутки', { skip }, () => {
  let browser, page;
  before(async () => {
    browser = await puppeteer.launch({
      executablePath: process.env.PUPPETEER_EXECUTABLE_PATH,
      headless: true,
      ignoreDefaultArgs: ['--hide-scrollbars'],
      args: ['--proxy-server=127.0.0.1:9', '--proxy-bypass-list=<-loopback>'],
    });
    page = await browser.newPage();
  });
  after(async () => {
    await browser?.close();
  });

  test('довгий документ: вертикальна прокрутка є, горизонтальної немає', async () => {
    // Розмір вікна — як у iframe клієнта: ширина A4, висота панелі перегляду.
    await page.setViewport({ width: Math.ceil(A4_WIDTH_PX), height: 700 });
    const inner = blocksToHtml([
      { type: 'heading', content: 'Довгий звіт' },
      ...Array.from({ length: 30 }, (_, i) => ({
        type: 'text',
        content: `Абзац ${i + 1}. ` + 'Текст. '.repeat(40),
      })),
      {
        type: 'table',
        columns: [
          { key: 'a', label: 'Колонка А' },
          { key: 'b', label: 'Колонка Б' },
        ],
      },
    ]);
    const rows = Array.from({ length: 60 }, (_, i) => ({ a: 'Значення ' + i, b: 'Б' + i }));
    await page.setContent(documentHtml(renderTemplate(inner, { rows }), 'Звіт', '', { preview: true }), {
      waitUntil: 'load',
    });
    const m = await page.evaluate(() => {
      const d = document.documentElement;
      return {
        clientW: d.clientWidth,
        scrollH: d.scrollHeight,
        clientH: d.clientHeight,
        hScrollbar: window.innerHeight - d.clientHeight,
      };
    });
    assert.ok(m.scrollH > m.clientH, 'документ довший за вікно (є вертикальна прокрутка)');
    assert.ok(m.clientW < Math.ceil(A4_WIDTH_PX), 'смуга прокручування займає ширину (сценарій відтворено)');
    assert.equal(m.hScrollbar, 0, 'горизонтальної смуги прокручування немає');
  });
});
