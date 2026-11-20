// Браузер: адаптивність усіх розділів на вузьких екранах (320–390 px) і низькому вікні. Для кожного розділу й
// модального вікна перевіряється відсутність горизонтального переповнення сторінки; у разі помилки тест називає
// елементи, що виходять за межі екрана. Production-збірка клієнта; ТЕСТОВА БД.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import puppeteer from 'puppeteer-core';
import { createHarness, chromeAvailable, PASSWORD } from './support/harness.js';

const CLIENT_DIR = path.resolve(import.meta.dirname, '../../client');
const VITE = path.join(CLIENT_DIR, 'node_modules/vite/bin/vite.js');
const freePort = () =>
  new Promise((res, rej) => {
    const s = net.createServer();
    s.once('error', rej);
    s.listen(0, 'localhost', () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
  });
const clientPort = await freePort();
const ORIGIN = `http://localhost:${clientPort}`;
const h = await createHarness({ FRONTEND_URL: ORIGIN });
const skip =
  h.skip ||
  (!chromeAvailable() && 'Chrome недоступний') ||
  (!existsSync(VITE) && 'не встановлено залежності клієнта (client/node_modules)');
const SHOTS = process.env.UI_SCREENSHOT_DIR;
const VIEWPORTS = [
  { width: 320, height: 568, isMobile: true, hasTouch: true },
  { width: 360, height: 640, isMobile: true, hasTouch: true },
  { width: 390, height: 844, isMobile: true, hasTouch: true },
  { width: 1366, height: 600 },
];

describe('Браузер: адаптивність розділів (320–390 px і низьке вікно)', { skip }, () => {
  let browser, apiServer, vite, work, admin, template;
  before(async () => {
    await h.start();
    await h.resetDb();
    admin = await h.createUser('rs-admin@t.test', { role: 'admin' });
    await h.query(
      "INSERT INTO sales(document_no,customer,department,amount,sold_at) VALUES('SF-1','ТОВ «Дуже довга назва клієнта для перевірки перенесення»','Опт',5250,'2026-10-11')",
    );
    template = (
      await h.api('POST', '/api/templates', {
        user: admin,
        body: {
          name: 'Звіт про продажі з довгою назвою для перевірки вузьких екранів',
          is_published: true,
          blocks: [
            { type: 'heading', content: 'Звіт про продажі' },
            {
              type: 'text',
              content: 'Період: {{period_start}} — {{period_end}}. Менеджер: {{manager_name}}',
            },
            {
              type: 'table',
              columns: [
                { key: 'document_no', label: 'Документ' },
                { key: 'customer', label: 'Клієнт' },
                { key: 'department', label: 'Відділ' },
                { key: 'amount', label: 'Сума' },
              ],
            },
          ],
        },
      })
    ).json.template;
    await h.api('POST', '/api/subscriptions', {
      user: admin,
      body: { template_id: template.id, frequency: 'monthly', day_of_month: 31, send_at: '09:00' },
    });
    // Шаблон з описом — для пошуку в каталозі за описом.
    await h.api('POST', '/api/templates', {
      user: admin,
      body: {
        name: 'ТТН (Накладна)',
        description: 'Товарно-транспортна накладна для відправки зі складу',
        is_published: true,
        blocks: [{ type: 'text', content: 'Накладна' }],
      },
    });
    const form = new FormData();
    form.append('name', 'Імпортований акт');
    form.append(
      'file',
      new Blob(['<h2>Акт</h2><p>Для {{manager_name}}</p>'], { type: 'text/html' }),
      'akt.html',
    );
    await h.api('POST', '/api/templates/upload', { user: admin, body: form });
    apiServer = h.app.listen(0, 'localhost');
    await new Promise(r => apiServer.once('listening', r));
    work = mkdtempSync(path.join(tmpdir(), 'reportgen-ui-rs-'));
    await promisify(execFile)(
      process.execPath,
      [VITE, 'build', '--outDir', path.join(work, 'dist'), '--emptyOutDir'],
      {
        cwd: CLIENT_DIR,
        env: { ...process.env, VITE_API_URL: `http://localhost:${apiServer.address().port}/api` },
      },
    );
    vite = spawn(
      process.execPath,
      [
        VITE,
        'preview',
        '--outDir',
        path.join(work, 'dist'),
        '--port',
        String(clientPort),
        '--strictPort',
        '--host',
        'localhost',
      ],
      { cwd: CLIENT_DIR, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    await new Promise((res, rej) => {
      vite.stdout.on('data', d => {
        if (/Local/i.test(String(d))) res();
      });
      vite.once('exit', c => rej(new Error('Vite ' + c)));
      setTimeout(() => rej(new Error('Vite не запустився')), 60000);
    });
    browser = await puppeteer.launch({
      executablePath: process.env.PUPPETEER_EXECUTABLE_PATH,
      headless: true,
      args: ['--proxy-bypass-list=<-loopback>'],
    });
  });
  after(async () => {
    await browser?.close();
    vite?.kill();
    apiServer?.close();
    await h.stop();
    if (work) rmSync(work, { recursive: true, force: true });
  });

  // Елементи, що виходять за правий край екрана (без фіксованих і прихованих за межами панелей).
  const overflow = page =>
    page.evaluate(() => {
      if (document.documentElement.scrollWidth <= window.innerWidth + 1) return [];
      return [...document.querySelectorAll('body *')]
        .filter(e => {
          const r = e.getBoundingClientRect();
          return r.width && r.right > window.innerWidth + 1 && getComputedStyle(e).position !== 'fixed';
        })
        .slice(0, 6)
        .map(
          e =>
            `${e.tagName.toLowerCase()}.${String(e.className).split(' ')[0]}:${Math.round(e.getBoundingClientRect().right)}`,
        );
    });
  const clickText = (page, selector, text) =>
    page.evaluate(
      (s, t) => {
        const el = [...document.querySelectorAll(s)].find(e => e.textContent.trim().includes(t));
        if (!el) throw new Error('немає елемента ' + s + ' «' + t + '»');
        el.click();
      },
      selector,
      text,
    );
  const settle = () => new Promise(r => setTimeout(r, 450));

  for (const vp of VIEWPORTS) {
    test(`${vp.width}×${vp.height}: усі розділи й модальні вікна без горизонтального переповнення`, async () => {
      const ctx = await browser.createBrowserContext();
      const p = await ctx.newPage();
      const errors = [];
      p.on('pageerror', e => errors.push(e.message));
      await p.setViewport(vp);
      await p.goto(ORIGIN, { waitUntil: 'networkidle0' });
      const problems = [];
      const check = async label => {
        await settle(p);
        const o = await overflow(p);
        if (o.length) problems.push(`${label}: ${o.join(', ')}`);
        if (SHOTS) await p.screenshot({ path: path.join(SHOTS, `rs-${vp.width}x${vp.height}-${label}.png`) });
      };
      await check('вхід');
      await p.type('input[type=email]', 'rs-admin@t.test');
      await p.type('input[type=password]', PASSWORD);
      await Promise.all([p.keyboard.press('Enter'), p.waitForSelector('.sidebar', { timeout: 15000 })]);
      await p.waitForSelector('.template-card');
      const mobile = await p.$eval('.mobile-menu', b => getComputedStyle(b).display !== 'none');
      const go = async label => {
        if (mobile) {
          await p.click('.mobile-menu');
          await settle(p);
        }
        await clickText(p, '.sidebar .nav-item', label);
      };
      await check('каталог');
      // Пошук у каталозі: порожній результат — повідомлення й кнопка без переповнення екрана.
      await p.type('.catalog-search input', 'немає такого шаблону звіту');
      await p.waitForSelector('.catalog-no-results');
      await check('каталог-пошук-порожній');
      await clickText(p, '.catalog-no-results button', 'Очистити пошук');
      await p.waitForSelector('.template-card');
      if (mobile) {
        await p.click('.mobile-menu');
        await check('мобільне-меню');
        await p.click('.nav-close');
      }
      // Генерація: форма, HTML-перегляд, форма розсилки.
      await p.evaluate(() =>
        [...document.querySelectorAll('.template-card')]
          .find(c => c.querySelector('h3').textContent.startsWith('Звіт про продажі'))
          .querySelector('.template-footer button')
          .click(),
      );
      await p.waitForSelector('#param-date_from');
      await check('генерація');
      await clickText(p, 'button', 'Попередній перегляд');
      await p.waitForSelector('.sheet-preview iframe');
      await check('генерація-перегляд');
      await clickText(p, 'button', 'Налаштувати автоматичну розсилку');
      await p.waitForSelector('.modal .sub-form');
      // Вікно розсилки — звичайний клас замість :has() (сумісність із Chrome 100+ і Firefox 95+ за ТЗ 4.5).
      assert.equal(
        await p.$eval('.modal .sub-form', f => {
          const m = f.closest('.modal');
          return m.classList.contains('modal-subscription') ? getComputedStyle(m).minWidth : 'немає класу';
        }),
        '0px',
      );
      await check('форма-розсилки');
      await p.click('.modal .modal-close');
      // Конструктор: редагування й перегляд.
      await go('Конструктор');
      await p.waitForSelector('.builder-tabs');
      await check('конструктор');
      await clickText(p, '.builder-tabs button', 'Перегляд');
      await p.waitForSelector('.builder-preview .sheet-preview iframe', { timeout: 15000 });
      await check('конструктор-перегляд');
      // Розсилка: список, історія, редагування.
      await go('Розсилка');
      await p.waitForSelector('.sub-card');
      await check('розсилка');
      await clickText(p, '.sub-card .tiny-action', 'Редагувати');
      await p.waitForSelector('.modal .sub-form');
      await check('розсилка-редагування');
      await p.click('.modal .modal-close');
      // Адміністрування: панель, перегляд і редагування шаблону, налаштування тегів.
      await go('Адміністрування');
      await p.waitForSelector('.templates-table');
      await check('адміністрування');
      await p.$eval('tr[data-template="Імпортований акт"]', r =>
        [...r.querySelectorAll('button')].find(b => b.textContent === 'Редагувати').click(),
      );
      await p.waitForSelector('.modal .html-editor');
      await clickText(p, '.modal button', 'Перегляд без збереження');
      await p.waitForSelector('.modal .sheet-preview iframe', { timeout: 15000 });
      await check('редагування-HTML');
      await p.click('.modal .modal-close');
      await go('Історія звітів');
      await check('історія');
      await go('Мій профіль');
      await check('профіль');
      await ctx.close();
      assert.deepEqual(errors, []);
      assert.deepEqual(problems, [], 'горизонтальне переповнення:\n' + problems.join('\n'));
    });
  }

  test('пошук у каталозі: за назвою й описом, без урахування регістру; порожній результат; очищення', async () => {
    const ctx = await browser.createBrowserContext();
    const p = await ctx.newPage();
    const errors = [];
    p.on('pageerror', e => errors.push(e.message));
    const apiCalls = [];
    p.on('request', r => {
      if (r.url().includes('/api/')) apiCalls.push(r.url());
    });
    await p.setViewport({ width: 1366, height: 900 });
    await p.goto(ORIGIN, { waitUntil: 'networkidle0' });
    await p.type('input[type=email]', 'rs-admin@t.test');
    await p.type('input[type=password]', PASSWORD);
    await Promise.all([p.keyboard.press('Enter'), p.waitForSelector('.template-card', { timeout: 15000 })]);
    const titles = () => p.$$eval('.template-card h3', hs => hs.map(x => x.textContent));
    const all = await titles();
    assert.equal(all.length, 3, all.join(', '));
    const search = async value => {
      await p.$eval(
        '.catalog-search input',
        (el, v) => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v);
          el.dispatchEvent(new Event('input', { bubbles: true }));
        },
        value,
      );
      await new Promise(r => setTimeout(r, 150));
    };
    const callsBefore = apiCalls.length;
    await search('ттн');
    assert.deepEqual(await titles(), ['ТТН (Накладна)'], 'за назвою, без урахування регістру');
    await search('  зі   СКЛАДУ ');
    assert.deepEqual(await titles(), ['ТТН (Накладна)'], 'за описом; кілька слів і зайві пробіли');
    await search('імпортований');
    assert.deepEqual(await titles(), ['Імпортований акт']);
    assert.match(await p.$eval('.section-title span', s => s.textContent), /Знайдено 1 з 3/);
    assert.equal(
      await p.$eval('.metric strong', s => s.textContent),
      '3',
      'метрика показує всі доступні шаблони',
    );
    await search('рахунок-фактура');
    assert.deepEqual(await titles(), []);
    assert.match(
      await p.$eval('.catalog-no-results', e => e.textContent),
      /Нічого не знайдено.*рахунок-фактура/,
    );
    assert.equal(
      await p.$('.empty-state:not(.catalog-no-results)'),
      null,
      'не плутається з порожнім каталогом',
    );
    await clickText(p, '.catalog-no-results button', 'Очистити пошук');
    await p.waitForSelector('.template-card');
    assert.deepEqual(await titles(), all, 'після очищення — усі шаблони в тому ж порядку');
    assert.equal(await p.$eval('.catalog-search input', i => i.value), '');
    assert.equal(apiCalls.length, callsBefore, 'пошук не звертається до API');
    assert.deepEqual(errors, []);
    await ctx.close();
  });
});

test('стилі клієнта не використовують :has() (Chrome 100–104 і Firefox 95–120 його не підтримують)', async () => {
  const { readFileSync } = await import('node:fs');
  const css = readFileSync(path.join(CLIENT_DIR, 'src/style.css'), 'utf8');
  assert.doesNotMatch(css, /:has\(/);
});
