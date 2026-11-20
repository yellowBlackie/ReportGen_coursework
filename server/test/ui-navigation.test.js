// Регресійний тест інтерфейсу (P2-A): перехід між сторінками не повинен ламати застосунок.
// Помилка, що перевіряється: після сторінки «Розсилка» перехід на іншу сторінку давав білий екран,
// бо useEffect отримував Promise замість функції очищення (React викликав його під час розмонтування).
// Тест запускає справжній клієнт (Vite dev і production-збірку) у Chrome проти API на ТЕСТОВІЙ БД.
// Production-збірка створюється в тимчасовому каталозі ОС, не в проєкті.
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

// Сторінки, на які переходимо з «Розсилки» (і назад), та текст, який має з'явитися.
const USER_PAGES = [
  ['Каталог шаблонів', 'Каталог шаблонів'],
  ['Конструктор', 'Конструктор шаблонів'],
  ['Історія звітів', 'Історія звітів'],
  ['Мій профіль', 'Мій профіль'],
];
const ADMIN_PAGES = [...USER_PAGES, ['Адміністрування', 'Панель керування']];

describe('Навігація в інтерфейсі без збоїв (dev і production)', { skip }, () => {
  let browser, apiServer, apiUrl, user, admin, distDir;
  before(async () => {
    await h.start();
    await h.resetDb();
    user = await h.createUser('ui-user@t.test');
    admin = await h.createUser('ui-admin@t.test', { role: 'admin' });
    const t = await h.createTemplate(admin, { published: true });
    await h.api('POST', '/api/subscriptions', {
      user,
      body: { template_id: t.id, frequency: 'weekly', send_at: '09:00', parameters: {} },
    });
    apiServer = h.app.listen(0, 'localhost');
    await new Promise(r => apiServer.once('listening', r));
    apiUrl = `http://localhost:${apiServer.address().port}/api`;
    browser = await puppeteer.launch({
      executablePath: process.env.PUPPETEER_EXECUTABLE_PATH,
      headless: true,
      args: ['--proxy-bypass-list=<-loopback>'],
    });
  });
  after(async () => {
    await browser?.close();
    apiServer?.close();
    await h.stop();
    if (distDir) rmSync(distDir, { recursive: true, force: true });
  });

  async function startClient(args) {
    const proc = spawn(
      process.execPath,
      [VITE, ...args, '--port', String(clientPort), '--strictPort', '--host', 'localhost'],
      { cwd: CLIENT_DIR, env: { ...process.env, VITE_API_URL: apiUrl }, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    await new Promise((res, rej) => {
      proc.stdout.on('data', d => {
        if (/Local/i.test(String(d))) res();
      });
      proc.once('exit', c => rej(new Error('Vite завершився з кодом ' + c)));
      setTimeout(() => rej(new Error('Vite не запустився')), 60000);
    });
    return proc;
  }
  // Вхід, потім багаторазові переходи «Розсилка» → сторінка → «Розсилка» → ... Збирає помилки JavaScript.
  async function walk(email, pages) {
    const ctx = await browser.createBrowserContext();
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push('pageerror: ' + e.message));
    // Помилки завантаження ресурсів перевіряються за URL (у консолі адреси немає). Очікувані й дозволені:
    // 401 від /api/me до входу (перевірка сесії) і відсутній /favicon.ico. Усе інше — помилка тесту.
    page.on('console', m => {
      if (m.type() === 'error' && !/^Failed to load resource/.test(m.text()))
        errors.push('console: ' + m.text());
    });
    page.on('response', r => {
      const url = new URL(r.url());
      if (
        r.status() >= 400 &&
        !(r.status() === 401 && url.pathname === '/api/me') &&
        url.pathname !== '/favicon.ico'
      )
        errors.push(`HTTP ${r.status()} ${url.pathname}`);
    });
    try {
      await page.goto(ORIGIN, { waitUntil: 'networkidle0' });
      await page.type('input[type=email]', email);
      await page.type('input[type=password]', PASSWORD);
      await Promise.all([page.keyboard.press('Enter'), page.waitForSelector('.sidebar', { timeout: 15000 })]);
      const go = async label => {
        await (await page.waitForSelector(`.sidebar ::-p-text(${label})`, { timeout: 5000 })).click();
        await sleep(400);
      };
      const visible = () => page.evaluate(() => document.getElementById('root').innerText);
      for (const [label, heading] of pages) {
        await go('Розсилка');
        assert.match(await visible(), /Розсилка звітів/, 'сторінка «Розсилка» відкрилася');
        await go(label);
        const text = await visible();
        assert.ok(text.trim().length > 0, `білий екран після переходу «Розсилка» → «${label}»`);
        assert.ok(
          text.includes(heading),
          `після переходу «Розсилка» → «${label}» немає заголовка «${heading}»`,
        );
      }
      // Повернення на «Розсилку» після всіх переходів і ще раз з неї — на каталог.
      await go('Розсилка');
      await go('Каталог шаблонів');
      assert.match(await visible(), /Каталог шаблонів/);
      await sleep(300);
      assert.deepEqual(errors, [], 'помилки JavaScript у браузері');
    } finally {
      await ctx.close();
    }
  }

  describe('режим розробки (Vite dev)', () => {
    let proc;
    before(async () => {
      proc = await startClient([]);
    });
    after(() => proc?.kill());
    test('користувач: «Розсилка» → каталог, конструктор, історія, профіль', () =>
      walk('ui-user@t.test', USER_PAGES));
    test('адміністратор: «Розсилка» → усі сторінки, включно з адмініструванням', () =>
      walk('ui-admin@t.test', ADMIN_PAGES));
  });

  describe('production-збірка (vite build + preview)', () => {
    let proc;
    before(async () => {
      distDir = mkdtempSync(path.join(tmpdir(), 'reportgen-dist-'));
      await promisify(execFile)(process.execPath, [VITE, 'build', '--outDir', distDir, '--emptyOutDir'], {
        cwd: CLIENT_DIR,
        env: { ...process.env, VITE_API_URL: apiUrl },
      });
      proc = await startClient(['preview', '--outDir', distDir]);
    });
    after(() => proc?.kill());
    test('користувач: «Розсилка» → каталог, конструктор, історія, профіль', () =>
      walk('ui-user@t.test', USER_PAGES));
    test('адміністратор: «Розсилка» → усі сторінки, включно з адмініструванням', () =>
      walk('ui-admin@t.test', ADMIN_PAGES));
  });
});
