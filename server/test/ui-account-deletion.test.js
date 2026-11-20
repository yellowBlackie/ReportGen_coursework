// Браузер (P2-C.1): видалення облікового запису власника шаблонів. Власник видаляє акаунт у профілі →
// підписник бачить призупинену підписку й історію з позначкою архіву → адміністратор бачить архівний шаблон
// без власника, переглядає й відновлює його. Production-збірка клієнта в тимчасовому каталозі ОС; ТЕСТОВА БД.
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
const SHOTS = process.env.UI_SCREENSHOT_DIR;

describe('Браузер: видалення облікового запису власника шаблонів', { skip }, () => {
  let browser, apiServer, vite, work, pub, sub;
  before(async () => {
    await h.start();
    await h.resetDb();
    const admin = await h.createUser('ad-admin@t.test', { role: 'admin' }),
      owner = await h.createUser('ad-owner@t.test'),
      reader = await h.createUser('ad-reader@t.test');
    pub = (
      await h.api('POST', '/api/templates', {
        user: owner,
        body: { name: 'Спільний звіт', blocks: [{ type: 'text', content: 'Для {{manager_name}}' }] },
      })
    ).json.template;
    await h.api('PUT', `/api/templates/${pub.id}`, { user: admin, body: { is_published: true } });
    await h.api('POST', '/api/templates', {
      user: owner,
      body: { name: 'Особиста чернетка', blocks: [{ type: 'text', content: 'Нотатки' }] },
    });
    sub = (
      await h.api('POST', '/api/subscriptions', {
        user: reader,
        body: { template_id: pub.id, frequency: 'weekly', send_at: '09:00', parameters: {} },
      })
    ).json.subscription;
    await h.query(
      "INSERT INTO reports(user_id,template_id,filename,parameters) VALUES($1,$2,'report-2026-11-01.pdf','{}')",
      [reader.id, pub.id],
    );
    apiServer = h.app.listen(0, 'localhost');
    await new Promise(r => apiServer.once('listening', r));
    work = mkdtempSync(path.join(tmpdir(), 'reportgen-ui-ad-'));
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

  async function session(email) {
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
    await page.type('input[type=password]', PASSWORD);
    await Promise.all([page.keyboard.press('Enter'), page.waitForSelector('.sidebar', { timeout: 15000 })]);
    return { page, ctx };
  }
  const go = async (page, label) => {
    await (await page.waitForSelector(`.sidebar ::-p-text(${label})`)).click();
    await sleep(500);
  };
  const click = async (page, text, scope = '') => {
    await (await page.waitForSelector(`${scope} ::-p-text(${text})`.trim())).click();
  };
  const toast = async page => {
    const el = await page.waitForSelector('.toast span', { timeout: 10000 });
    const t = await el.evaluate(e => e.textContent);
    await page.$eval('.toast button', b => b.click());
    await sleep(150);
    return t;
  };
  const shot = async (page, name, selector) => {
    if (!SHOTS) return;
    const el = selector && (await page.$(selector));
    await (el || page).screenshot({ path: path.join(SHOTS, name + '.png') });
  };

  test('власник видаляє обліковий запис; підписник і адміністратор бачать коректні наслідки', async () => {
    // ---- Власник ----
    const { page: o, ctx: octx } = await session('ad-owner@t.test');
    await go(o, 'Мій профіль');
    const warning = await o.$eval('.danger-zone p', e => e.textContent);
    assert.match(warning, /неопубліковані шаблони буде видалено/);
    assert.match(warning, /переміщено в архів без зазначення власника/);
    await click(o, 'Видалити акаунт', '.danger-zone');
    await o.type('.danger-zone input[type=password]', 'wrong-password-1');
    await click(o, 'Підтвердити видалення', '.danger-zone');
    assert.equal(await toast(o), 'Невірний пароль');
    await o.$eval('.danger-zone input[type=password]', e => {
      e.value = '';
    });
    await o.click('.danger-zone input[type=password]', { clickCount: 3 });
    await o.keyboard.press('Backspace');
    await o.type('.danger-zone input[type=password]', PASSWORD);
    await shot(o, 'p2c1-profile', '.danger-zone');
    await click(o, 'Підтвердити видалення', '.danger-zone');
    assert.equal(
      await toast(o),
      'Обліковий запис видалено. Шаблонів переміщено в архів: 1. Видалено чернеток: 1',
    );
    await o.waitForSelector('input[type=email]');
    assert.deepEqual(o.errors, []);
    await octx.close();
    // ---- Підписник ----
    const { page: r, ctx: rctx } = await session('ad-reader@t.test');
    assert.ok(
      !(await r.$eval('#root', e => e.innerText)).includes('Спільний звіт'),
      'архівного шаблону немає в каталозі',
    );
    await go(r, 'Розсилка');
    // P2-D: картка підписки — призупинена, з позначкою архіву; відновлення недоступне.
    const card = await (await r.waitForSelector('.sub-card')).evaluate(e => e.innerText);
    assert.match(card, /Спільний звіт/);
    assert.match(card, /Призупинено/);
    assert.match(card, /Шаблон перенесено в архів/);
    const actions = Object.fromEntries(
      await r.$$eval('.sub-card .tiny-action', bs => bs.map(b => [b.textContent.trim(), b.disabled])),
    );
    assert.equal(actions['Відновити'], true);
    await go(r, 'Історія звітів');
    assert.match(await r.$eval('.simple-row', e => e.innerText), /Спільний звіт\s*шаблон в архіві/);
    assert.deepEqual(r.errors, []);
    await rctx.close();
    // ---- Адміністратор ----
    const { page: a, ctx: actx } = await session('ad-admin@t.test');
    await go(a, 'Адміністрування');
    await a.waitForSelector('.manager-filters');
    await a.$eval('.manager-filters label:nth-of-type(3) select', s => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, 'archived');
      s.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await a.waitForSelector('tr[data-template="Спільний звіт"]');
    const row = await a.$eval('tr[data-template="Спільний звіт"]', e => e.innerText.replace(/\s+/g, ' '));
    assert.match(row, /Власника видалено/);
    assert.match(row, /В архіві/);
    assert.equal(
      await a.$('tr[data-template="Особиста чернетка"]'),
      null,
      'приватної чернетки видаленого користувача немає',
    );
    await shot(a, 'p2c1-admin-archive', '.templates-manager');
    const act = label =>
      a.$eval(
        'tr[data-template="Спільний звіт"]',
        (e, l) => [...e.querySelectorAll('button')].find(b => b.textContent === l).click(),
        label,
      );
    await act('Переглянути');
    await a.waitForSelector('.modal .template-meta-list');
    assert.match(await a.$eval('.modal .template-meta-list', e => e.innerText), /Власника видалено/);
    await a.keyboard.press('Escape');
    await sleep(200);
    await act('Відновити');
    assert.match(await toast(a), /відновлено як чернетку/);
    assert.equal(
      (await h.query('SELECT active FROM subscriptions WHERE id=$1', [sub.id])).rows[0].active,
      false,
      'підписка лишається призупиненою',
    );
    assert.equal(
      (await h.query('SELECT owner_id FROM templates WHERE id=$1', [pub.id])).rows[0].owner_id,
      null,
    );
    assert.deepEqual(a.errors, []);
    await actx.close();
  });
});
