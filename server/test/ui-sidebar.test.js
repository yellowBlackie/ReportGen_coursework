// Браузер: бічна панель — блок профілю й кнопка виходу доступні за будь-якої висоти вікна (desktop, мала висота,
// масштабування 200 %, мобільний режим), без горизонтального переповнення. Production-збірка; ТЕСТОВА БД.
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

describe('Браузер: бічна панель за різної висоти вікна', { skip }, () => {
  let browser, apiServer, vite, work;
  before(async () => {
    await h.start();
    await h.resetDb();
    await h.createUser('sb-admin@t.test', { role: 'admin' });
    apiServer = h.app.listen(0, 'localhost');
    await new Promise(r => apiServer.once('listening', r));
    work = mkdtempSync(path.join(tmpdir(), 'reportgen-ui-sb-'));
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

  async function session(viewport) {
    const ctx = await browser.createBrowserContext();
    const page = await ctx.newPage();
    page.errors = [];
    page.on('pageerror', e => page.errors.push(e.message));
    await page.setViewport(viewport);
    await page.goto(ORIGIN, { waitUntil: 'networkidle0' });
    await page.type('input[type=email]', 'sb-admin@t.test');
    await page.type('input[type=password]', PASSWORD);
    await Promise.all([page.keyboard.press('Enter'), page.waitForSelector('.sidebar', { timeout: 15000 })]);
    return { page, ctx };
  }
  // Геометрія блоку профілю відносно вікна й самої панелі (з урахуванням прокручування панелі).
  const geometry = page =>
    page.evaluate(() => {
      const s = document.querySelector('.sidebar'),
        m = document.querySelector('.user-menu'),
        role = m.querySelector('.user-text span'),
        out = m.querySelector('button');
      const r = x => {
        const b = x.getBoundingClientRect();
        return { top: b.top, bottom: b.bottom, left: b.left, right: b.right };
      };
      return {
        vh: innerHeight,
        vw: innerWidth,
        sidebar: r(s),
        menu: r(m),
        role: r(role),
        logout: r(out),
        roleText: role.textContent,
        scrollable: s.scrollHeight > s.clientHeight,
        hOverflow: s.scrollWidth > s.clientWidth + 1 || document.documentElement.scrollWidth > innerWidth + 1,
      };
    });
  // Блок профілю повністю видно у вікні (після прокручування до нього, якщо панель прокручується).
  async function assertProfileReachable(page, label) {
    await page.$eval('.user-menu', e => e.scrollIntoView({ block: 'end' }));
    await sleep(150);
    const g = await geometry(page);
    assert.equal(g.hOverflow, false, `${label}: без горизонтального переповнення`);
    assert.ok(
      g.menu.bottom <= g.vh + 0.5 && g.menu.top >= 0,
      `${label}: блок профілю у вікні (${Math.round(g.menu.top)}–${Math.round(g.menu.bottom)} при висоті ${g.vh})`,
    );
    assert.ok(g.role.bottom <= g.vh + 0.5, `${label}: напис ролі видно повністю`);
    assert.ok(g.menu.bottom <= g.sidebar.bottom + 0.5, `${label}: блок профілю не обрізано межею панелі`);
    assert.equal(g.roleText, 'Адміністратор');
    // Кнопка виходу — справжній клік у точку на екрані (перевіряє, що вона не перекрита й досяжна).
    const hit = await page.evaluate(
      ({ x, y }) => {
        const el = document.elementFromPoint(x, y);
        return Boolean(el?.closest('.user-menu button'));
      },
      { x: (g.logout.left + g.logout.right) / 2, y: (g.logout.top + g.logout.bottom) / 2 },
    );
    assert.ok(hit, `${label}: кнопка виходу досяжна`);
    return g;
  }

  test('стандартний desktop 1366×900 і 1920×1080: профіль видно без прокручування', async () => {
    for (const vp of [
      { width: 1366, height: 900 },
      { width: 1920, height: 1080 },
    ]) {
      const { page: p, ctx } = await session(vp);
      const g = await geometry(p);
      assert.ok(
        g.menu.bottom <= g.vh && g.role.bottom <= g.vh,
        `${vp.width}×${vp.height}: профіль у вікні без прокручування`,
      );
      await assertProfileReachable(p, `${vp.width}×${vp.height}`);
      if (SHOTS) await p.screenshot({ path: path.join(SHOTS, `sidebar-${vp.width}x${vp.height}.png`) });
      assert.deepEqual(p.errors, []);
      await ctx.close();
    }
  });

  test('мала висота вікна (1366×560, 1280×480) і масштабування 200 % (683×450): профіль і вихід доступні', async () => {
    for (const vp of [
      { width: 1366, height: 560 },
      { width: 1280, height: 480 },
      { width: 683, height: 450, deviceScaleFactor: 2 },
    ]) {
      const { page: p, ctx } = await session(vp);
      // За ширини ≤ 760 px (зокрема масштаб 200 %) панель — висувне меню: користувач спершу відкриває його.
      if (await p.$eval('.mobile-menu', b => getComputedStyle(b).display !== 'none')) {
        await p.click('.mobile-menu');
        await sleep(400);
      }
      await assertProfileReachable(p, `${vp.width}×${vp.height}`);
      if (SHOTS) await p.screenshot({ path: path.join(SHOTS, `sidebar-${vp.width}x${vp.height}.png`) });
      // Вихід справді працює з цієї позиції.
      await p.click('.user-menu button');
      await p.waitForSelector('input[type=email]', { timeout: 10000 });
      assert.deepEqual(p.errors, []);
      await ctx.close();
    }
  });

  test('мобільний режим (375×640, 360×520): відкрите меню прокручується до профілю; без горизонтального переповнення', async () => {
    for (const vp of [
      { width: 375, height: 640, isMobile: true, hasTouch: true },
      { width: 360, height: 520, isMobile: true, hasTouch: true },
    ]) {
      const { page: p, ctx } = await session(vp);
      await p.click('.mobile-menu');
      await sleep(400);
      await assertProfileReachable(p, `${vp.width}×${vp.height} (меню)`);
      if (SHOTS)
        await p.screenshot({ path: path.join(SHOTS, `sidebar-mobile-${vp.width}x${vp.height}.png`) });
      await p.click('.user-menu button');
      await p.waitForSelector('input[type=email]', { timeout: 10000 });
      assert.deepEqual(p.errors, []);
      await ctx.close();
    }
  });
});
