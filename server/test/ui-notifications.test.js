// Спливні повідомлення про помилки в браузері. Production-збірка клієнта в тимчасовому каталозі ОС; тестова БД.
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
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clientPort = await freePort();
const ORIGIN = `http://localhost:${clientPort}`;
const h = await createHarness({ FRONTEND_URL: ORIGIN });
const skip =
  h.skip ||
  (!chromeAvailable() && 'Chrome недоступний') ||
  (!existsSync(VITE) && 'не встановлено залежності клієнта (client/node_modules)');
const DATE_ERROR = 'Дата початку пізніше дати кінця';

describe('Браузер: спливні повідомлення про помилки', { skip }, () => {
  let browser, apiServer, vite, work;
  before(async () => {
    await h.start();
    await h.resetDb();
    const admin = await h.createUser('nt-admin@t.test', { role: 'admin' });
    await h.createUser('nt-user@t.test');
    await h.createUser('nt-other@t.test');
    await h.query(
      "INSERT INTO sales(document_no,customer,department,amount,sold_at) VALUES('SF-1','ТОВ А','Опт',10,'2026-10-11')",
    );
    await h.api('POST', '/api/templates', {
      user: admin,
      body: {
        name: 'Продажі',
        is_published: true,
        blocks: [
          { type: 'table', columns: [{ key: 'document_no', label: 'Документ' }] },
          { type: 'variable', content: 'grand_total', label: 'Разом' },
        ],
      },
    });
    apiServer = h.app.listen(0, 'localhost');
    await new Promise(r => apiServer.once('listening', r));
    work = mkdtempSync(path.join(tmpdir(), 'reportgen-ui-nt-'));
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

  async function open(email = 'nt-user@t.test', password = PASSWORD) {
    const ctx = await browser.createBrowserContext();
    const page = await ctx.newPage();
    page.errors = [];
    page.on('pageerror', e => page.errors.push(e.message));
    page.on('dialog', d => {
      page.errors.push('системне вікно');
      d.dismiss();
    });
    await page.setViewport({ width: 1366, height: 900 });
    await page.goto(ORIGIN, { waitUntil: 'networkidle0' });
    await page.type('input[type=email]', email);
    await page.type('input[type=password]', password);
    await page.keyboard.press('Enter');
    return { page, ctx };
  }
  async function session(email) {
    const s = await open(email);
    await s.page.waitForSelector('.sidebar', { timeout: 15000 });
    return s;
  }
  const go = async (page, label) => {
    await (await page.waitForSelector(`.sidebar ::-p-text(${label})`)).click();
    await sleep(400);
  };
  const setValue = (page, selector, value) =>
    page.$eval(
      selector,
      (el, v) => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      },
      value,
    );
  const toast = page =>
    page
      .$eval('.toast', t => ({
        text: t.querySelector('span').textContent,
        error: t.classList.contains('toast-error'),
      }))
      .catch(() => null);
  const button = (page, label) =>
    page.evaluate(
      l => [...document.querySelectorAll('button')].find(b => b.textContent.trim() === l).click(),
      label,
    );
  async function openGeneration(page) {
    await page.waitForSelector('.template-card');
    await page.evaluate(() =>
      [...document.querySelectorAll('.template-card')]
        .find(c => c.querySelector('h3').textContent === 'Продажі')
        .querySelector('.template-footer button')
        .click(),
    );
    await page.waitForSelector('#param-date_from');
  }
  // Помилка дат на сторінці генерації (перевірка форми на клієнті).
  async function dateError(page) {
    await setValue(page, '#param-date_from', '2026-10-20');
    await setValue(page, '#param-date_to', '2026-10-01');
    await button(page, 'Сторінки PDF');
    await page.waitForFunction(
      t => document.querySelector('.toast-error span')?.textContent === t,
      { timeout: 5000 },
      DATE_ERROR,
    );
  }

  test('сценарій користувача: виправлені дати й успішний перегляд PDF прибирають застаріле повідомлення', async () => {
    const { page: p, ctx } = await session('nt-user@t.test');
    await openGeneration(p);
    await dateError(p);
    assert.match(
      await p.$eval('#param-date_from-error', e => e.textContent),
      /пізніше/,
      'повідомлення під полем',
    );
    await setValue(p, '#param-date_from', '2026-09-01');
    await button(p, 'Сторінки PDF');
    await p.waitForSelector('iframe.pdf-preview', { timeout: 30000 });
    await p.waitForFunction(() => !document.querySelector('.toast-error'), { timeout: 3000 }).catch(() => {});
    assert.equal(await toast(p), null, 'після успішного перегляду PDF стара помилка не показується');
    // Те саме для HTML-перегляду.
    await dateError(p);
    await setValue(p, '#param-date_to', '2026-12-01');
    await button(p, 'Попередній перегляд');
    await p.waitForSelector('.sheet-preview iframe');
    await p.waitForFunction(() => !document.querySelector('.toast-error'), { timeout: 3000 }).catch(() => {});
    assert.equal(await toast(p), null, 'після успішного HTML-перегляду стара помилка не показується');
    assert.deepEqual(p.errors, []);
    await ctx.close();
  });

  test('невдалий вхід, потім успішний — у застосунку немає повідомлення «Невірний пароль»', async () => {
    const { page: p, ctx } = await open('nt-user@t.test', 'wrong-password-1');
    await p.waitForFunction(() => document.querySelector('.toast-error'), { timeout: 10000 });
    await p.$eval('input[type=password]', e => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(e, '');
      e.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await p.type('input[type=password]', PASSWORD);
    await p.keyboard.press('Enter');
    await p.waitForSelector('.sidebar', { timeout: 15000 });
    assert.equal(await toast(p), null);
    await ctx.close();
  });

  test('зміна розділу прибирає помилку; повідомлення про успіх після переходу лишається', async () => {
    const { page: p, ctx } = await session('nt-admin@t.test');
    await openGeneration(p);
    await dateError(p);
    await go(p, 'Історія звітів');
    assert.equal(await toast(p), null, 'помилка попереднього розділу не переноситься');
    // Успіх, показаний перед переходом (збереження шаблону → каталог), лишається.
    await go(p, 'Конструктор');
    await p.waitForSelector('.builder-sidebar');
    await button(p, 'Зберегти шаблон');
    await p.waitForSelector('.template-grid');
    assert.deepEqual(await toast(p), { text: 'Шаблон збережено', error: false });
    await ctx.close();
  });

  test('реєстрація: пароль понад 72 байти — помилка до відправлення; 72 байти кирилицею — успіх', async () => {
    const ctx = await browser.createBrowserContext();
    const p = await ctx.newPage();
    const registerCalls = [];
    p.on('request', r => {
      if (r.method() === 'POST' && r.url().endsWith('/auth/register')) registerCalls.push(r.url());
    });
    await p.setViewport({ width: 1366, height: 900 });
    await p.goto(ORIGIN, { waitUntil: 'networkidle0' });
    assert.equal(
      await p.$eval('input[type=password]', i => i.placeholder),
      '',
      'у формі входу немає підказки для нового пароля',
    );
    await button(p, 'Створити');
    await p.waitForFunction(() => document.querySelector('input[type=password]').placeholder !== '');
    assert.equal(await p.$eval('input[type=password]', i => i.placeholder), 'Не менше 8 символів');
    await p.type('input[type=email]', 'nt-long@t.test');
    await p.type('input[type=password]', 'ж'.repeat(37)); // 74 байти
    await p.waitForSelector('#password-error');
    assert.match(await p.$eval('#password-error', e => e.textContent), /72 байт/);
    assert.equal(await p.$eval('input[type=password]', i => i.getAttribute('aria-invalid')), 'true');
    await p.keyboard.press('Enter');
    await p.waitForFunction(() =>
      /72 байт/.test(document.querySelector('.toast-error span')?.textContent || ''),
    );
    assert.deepEqual(registerCalls, [], 'запит не надсилається');
    await p.keyboard.press('Backspace'); // 36 символів = 72 байти
    await p.waitForFunction(() => !document.querySelector('#password-error'));
    await p.keyboard.press('Enter');
    await p.waitForSelector('.sidebar', { timeout: 15000 });
    assert.equal(registerCalls.length, 1);
    await ctx.close();
  });

  test('запит сторінки генерації, що завершився помилкою вже після переходу в інший розділ, не показує повідомлення там', async () => {
    const { page: p, ctx } = await session('nt-user@t.test');
    await openGeneration(p);
    await p.setRequestInterception(true);
    let intercepted = false;
    p.on('request', req => {
      if (req.method() === 'POST' && req.url().endsWith('/pdf-preview')) {
        intercepted = true;
        setTimeout(
          () =>
            req
              .respond({
                status: 500,
                contentType: 'application/json',
                headers: {
                  'Access-Control-Allow-Origin': ORIGIN,
                  'Access-Control-Allow-Credentials': 'true',
                },
                body: JSON.stringify({ error: 'Пізня помилка генерації' }),
              })
              .catch(() => {}),
          1500,
        );
      } else req.continue().catch(() => {});
    });
    await setValue(p, '#param-date_from', '2026-10-01');
    await setValue(p, '#param-date_to', '2026-10-31');
    await button(p, 'Сторінки PDF');
    await go(p, 'Історія звітів');
    await sleep(2500);
    assert.ok(intercepted, 'запит відправлено');
    assert.equal(await toast(p), null, 'помилка залишеної сторінки не з’являється в іншому розділі');
    assert.deepEqual(p.errors, []);
    await ctx.close();
  });

  test('автоматичне закриття через 15 с, ручне закриття, послідовні повідомлення; повідомлення під полем лишається; успіх теж зникає', async () => {
    // Три незалежні вкладки паралельно, щоб не чекати 15 с тричі.
    const auto = (async () => {
      const { page: p, ctx } = await session('nt-user@t.test');
      await openGeneration(p);
      await dateError(p);
      await sleep(13000);
      assert.equal((await toast(p))?.text, DATE_ERROR, 'через 13 с повідомлення ще видно');
      await p.waitForFunction(() => !document.querySelector('.toast'), { timeout: 4500 });
      assert.match(
        await p.$eval('#param-date_from-error', e => e.textContent),
        /пізніше/,
        'повідомлення під полем не зникає автоматично',
      );
      // Ручне закриття ×.
      await dateError(p);
      await p.click('.toast button[aria-label="Закрити"]');
      assert.equal(await toast(p), null);
      await ctx.close();
    })();
    const sequence = (async () => {
      const { page: p, ctx } = await session('nt-user@t.test');
      await openGeneration(p);
      await dateError(p);
      await p.$eval('.toast', t => {
        t.dataset.first = '1';
      });
      await sleep(10000);
      await dateError(p); // нове повідомлення (той самий текст) — новий елемент і власний відлік
      assert.equal(await p.$eval('.toast', t => t.dataset.first || ''), '', 'показано нове повідомлення');
      await sleep(6500); // 16,5 с від першого: його таймер не повинен закрити друге
      assert.equal((await toast(p))?.text, DATE_ERROR, 'старий таймер не закрив нове повідомлення');
      await p.waitForFunction(() => !document.querySelector('.toast'), { timeout: 10000 });
      await ctx.close();
    })();
    const success = (async () => {
      const { page: p, ctx } = await session('nt-admin@t.test');
      await go(p, 'Адміністрування');
      await p.waitForSelector('.data-table select');
      // Окремий користувач і та сама роль — дія успішна, але не впливає на сесії інших вкладок.
      await p.evaluate(() => {
        const row = [...document.querySelectorAll('.data-table tbody tr')].find(r =>
          r.textContent.includes('nt-other@t.test'),
        );
        const s = row.querySelector('select');
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, 'user');
        s.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await p.waitForFunction(
        () => document.querySelector('.toast span')?.textContent === 'Дані користувача оновлено',
        { timeout: 5000 },
      );
      await sleep(13000);
      assert.deepEqual(
        await toast(p),
        { text: 'Дані користувача оновлено', error: false },
        'через 13 с повідомлення про успіх ще видно',
      );
      await p.waitForFunction(() => !document.querySelector('.toast'), { timeout: 4500 });
      // Ручне закриття повідомлення про успіх.
      await p.evaluate(() => {
        const s = [...document.querySelectorAll('.data-table tbody tr')]
          .find(r => r.textContent.includes('nt-other@t.test'))
          .querySelector('select');
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, 'admin');
        s.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await p.waitForSelector('.toast:not(.toast-error)', { timeout: 5000 });
      await p.click('.toast button[aria-label="Закрити"]');
      assert.equal(await toast(p), null);
      await ctx.close();
    })();
    await Promise.all([auto, sequence, success]);
  });
});
