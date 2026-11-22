// Браузер: завершення сесії на клієнті (401 від захищених маршрутів). Production-збірка клієнта
// в тимчасовому каталозі ОС, тестова БД, листи приймає локальний SMTP-сервер.
// Сесію робимо недійсною так само, як це робить сервер під час виходу на іншому пристрої: token_version+1.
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
import { startSmtp } from './support/smtp.js';

const CLIENT_DIR = path.resolve(import.meta.dirname, '../../client');
const VITE = path.join(CLIENT_DIR, 'node_modules/vite/bin/vite.js');
const SESSION_MESSAGE = 'Сеанс завершився. Увійдіть повторно.';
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
// Обмежене очікування умови: якщо подія не відбулася, тест падає з поясненням, а не зависає.
async function until(condition, what, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = condition();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`За ${timeoutMs} мс не дочекалися: ${what}`);
    await sleep(20);
  }
}
// Приватний шаблон користувача A: його назва не повинна з'явитися в сесії користувача Б.
const A_TEMPLATE = 'Приватний шаблон користувача A';
const clientPort = await freePort();
const ORIGIN = `http://localhost:${clientPort}`;
const h = await createHarness({ FRONTEND_URL: ORIGIN, EMAIL_VERIFICATION_REQUIRED: 'true' });
const skip =
  h.skip ||
  (!chromeAvailable() && 'Chrome недоступний') ||
  (!existsSync(VITE) && 'не встановлено залежності клієнта (client/node_modules)');

describe('Браузер: завершення сесії (401)', { skip }, () => {
  let browser, apiServer, vite, work, smtp, API, privateA;
  before(async () => {
    smtp = await startSmtp();
    Object.assign(process.env, { SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.port) });
    await h.start();
    await h.resetDb();
    const admin = await h.createUser('admin@t.test', { role: 'admin' });
    await h.createTemplate(admin, { published: true });
    for (const n of [1, 2, 3, 4, 5, 6, 7]) await h.createUser(`s${n}@t.test`);
    const a = await h.createUser('user-a@t.test');
    await h.createUser('user-b@t.test');
    const { id } = await h.createTemplate(a);
    privateA = (
      await h.query(
        'UPDATE templates SET name=$2 WHERE id=$1 RETURNING id,name,description,owner_id,source_type,variables,is_published,created_at,updated_at',
        [id, A_TEMPLATE],
      )
    ).rows[0];
    apiServer = h.app.listen(0, 'localhost');
    await new Promise(r => apiServer.once('listening', r));
    API = `http://localhost:${apiServer.address().port}/api`;
    work = mkdtempSync(path.join(tmpdir(), 'reportgen-ui-session-'));
    await promisify(execFile)(
      process.execPath,
      [VITE, 'build', '--outDir', path.join(work, 'dist'), '--emptyOutDir'],
      { cwd: CLIENT_DIR, env: { ...process.env, VITE_API_URL: API } },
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
    await smtp?.close();
    if (work) rmSync(work, { recursive: true, force: true });
  });

  // Кожне повідомлення, що з'явилося на екрані, записується в window.__toasts.
  async function openPage(ctx, url = ORIGIN) {
    const page = await ctx.newPage();
    page.errors = [];
    page.on('pageerror', e => page.errors.push(e.message));
    await page.evaluateOnNewDocument(() => {
      window.__toasts = [];
      new MutationObserver(list => {
        for (const m of list)
          for (const n of m.addedNodes)
            if (n.nodeType === 1 && n.classList.contains('toast')) window.__toasts.push(n.textContent);
      }).observe(document, { childList: true, subtree: true });
    });
    await page.setViewport({ width: 1366, height: 900 });
    await page.goto(url, { waitUntil: 'networkidle0' });
    return page;
  }
  async function newPage() {
    const ctx = await browser.createBrowserContext();
    return { ctx, page: await openPage(ctx) };
  }
  const loginForm = page => page.waitForSelector('form.auth-form input[type=password]');
  async function login(page, email, password = PASSWORD) {
    await loginForm(page);
    await page.click('input[type=email]', { count: 3 });
    await page.type('input[type=email]', email);
    await page.click('input[type=password]', { count: 3 });
    await page.type('input[type=password]', password);
    await page.keyboard.press('Enter');
  }
  async function signedIn(page, email) {
    await login(page, email);
    await page.waitForSelector('.sidebar', { timeout: 15000 });
  }
  const toasts = page => page.evaluate(() => window.__toasts);
  const meStatus = page =>
    page.evaluate(api => fetch(api + '/me', { credentials: 'include' }).then(r => r.status), API);
  const invalidate = email =>
    h.query('UPDATE users SET token_version=token_version+1 WHERE email=$1', [email]);
  const clickNav = (page, label) =>
    page.evaluate(
      l => [...document.querySelectorAll('.nav-item')].find(b => b.textContent.includes(l)).click(),
      label,
    );
  const logout = page => page.click('.user-menu button[title="Вийти"]');
  // Відповідь API, сформована тестом (CORS: клієнт і API на різних портах).
  const respond = (request, status, body) =>
    request.respond({
      status,
      contentType: 'application/json',
      headers: { 'Access-Control-Allow-Origin': ORIGIN, 'Access-Control-Allow-Credentials': 'true' },
      body: JSON.stringify(body),
    });
  async function assertSignedOut(page) {
    await loginForm(page);
    assert.equal(await page.$('.sidebar'), null, 'інтерфейс робочого простору прибрано');
  }

  test('звичайний вихід із чинної сесії: екран входу без повідомлень, сесію завершено на сервері', async () => {
    const { ctx, page } = await newPage();
    await signedIn(page, 's1@t.test');
    assert.equal(await meStatus(page), 200);
    await logout(page);
    await assertSignedOut(page);
    assert.deepEqual(await toasts(page), []);
    assert.equal(await meStatus(page), 401, 'cookie сесії більше не діє');
    assert.deepEqual(page.errors, []);
    await ctx.close();
  });

  test('вихід, коли сервер відповідає 401: локальний вихід однаково завершується, без помилки', async () => {
    const { ctx, page } = await newPage();
    await signedIn(page, 's2@t.test');
    await invalidate('s2@t.test');
    await logout(page);
    await assertSignedOut(page);
    assert.deepEqual(await toasts(page), [], 'користувач сам вийшов — повідомлення про помилку немає');
    assert.deepEqual(page.errors, []);
    await ctx.close();
  });

  test('втрата сесії під час роботи: екран входу й одне повідомлення; повторний вхід працює', async () => {
    const { ctx, page } = await newPage();
    await signedIn(page, 's3@t.test');
    await invalidate('s3@t.test');
    await clickNav(page, 'Історія звітів');
    await assertSignedOut(page);
    await page.waitForSelector('.toast-error');
    assert.equal(await page.$eval('.toast-error', e => e.textContent), SESSION_MESSAGE);
    assert.deepEqual(await toasts(page), [SESSION_MESSAGE]);
    await signedIn(page, 's3@t.test');
    assert.equal(await meStatus(page), 200);
    assert.deepEqual(page.errors, []);
    await ctx.close();
  });

  test('неправильний пароль під час входу — звичайна помилка входу, а не «сеанс завершився»', async () => {
    const { ctx, page } = await newPage();
    // Спершу була чинна сесія, потім звичайний вихід: стан клієнта після виходу не впливає на вхід.
    await signedIn(page, 's4@t.test');
    await logout(page);
    await assertSignedOut(page);
    await login(page, 's4@t.test', 'Wrong-password-1');
    await page.waitForSelector('.toast-error');
    assert.match(await page.$eval('.toast-error', e => e.textContent), /Невірний email або пароль/);
    assert.equal(await page.$('.sidebar'), null);
    assert.ok(!(await toasts(page)).includes(SESSION_MESSAGE));
    await signedIn(page, 's4@t.test');
    assert.deepEqual(page.errors, []);
    await ctx.close();
  });

  test('неправильний пароль підтвердження email не завершує чинну сесію', async () => {
    const before = smtp.mails.length;
    const reg = await h.api('POST', '/api/auth/register', {
      body: { email: 'pending@t.test', password: PASSWORD },
    });
    assert.equal(reg.status, 201, reg.text);
    const token = /#verify=([\w-]{43})/.exec((await smtp.waitFor(before + 1)).body)?.[1];
    assert.ok(token, 'лист із посиланням надійшов');
    const { ctx, page } = await newPage();
    await signedIn(page, 's5@t.test');
    // Посилання з листа відкрито в тому самому браузері, де вже є чинна сесія.
    const link = await openPage(ctx, `${ORIGIN}/#verify=${token}`);
    await link.waitForSelector('.verify-state input[type=password]');
    await link.type('.verify-state input[type=password]', 'Wrong-password-1');
    await link.keyboard.press('Enter');
    await link.waitForSelector('#verify-error');
    assert.match(await link.$eval('#verify-error', e => e.textContent), /Неправильний пароль/);
    assert.deepEqual(await toasts(link), []);
    assert.equal(await meStatus(link), 200, 'сесія лишилася чинною');
    await link.evaluate(() =>
      [...document.querySelectorAll('button')].find(b => b.textContent.includes('Повернутися')).click(),
    );
    await link.waitForSelector('.sidebar', { timeout: 15000 });
    assert.equal((await page.$('.sidebar')) !== null, true, 'перша вкладка теж лишилася в системі');
    assert.deepEqual([...page.errors, ...link.errors], []);
    await ctx.close();
  });

  test('помилка сервера 500 показується як є і не завершує сесію', async () => {
    const { ctx, page } = await newPage();
    await signedIn(page, 's6@t.test');
    await page.setRequestInterception(true);
    page.on('request', r => {
      if (r.isInterceptResolutionHandled()) return;
      if (r.url().endsWith('/api/reports') && r.method() === 'GET')
        respond(r, 500, { error: 'Внутрішня помилка сервера' });
      else r.continue();
    });
    await clickNav(page, 'Історія звітів');
    await page.waitForSelector('.toast-error');
    assert.equal(await page.$eval('.toast-error', e => e.textContent), 'Внутрішня помилка сервера');
    assert.notEqual(await page.$('.sidebar'), null, 'користувач лишається в системі');
    assert.equal(await meStatus(page), 200);
    assert.deepEqual(page.errors, []);
    await ctx.close();
  });

  test('кілька одночасних 401 — один вихід і одне повідомлення; запізнілий 401 старої сесії не завершує нову', async () => {
    const { ctx, page } = await newPage();
    await signedIn(page, 's7@t.test');
    await page.waitForSelector('.template-card');
    // Відкриття шаблону — два паралельні захищені запити, обидва отримують 401.
    await invalidate('s7@t.test');
    await page.click('.template-card .template-footer button');
    await assertSignedOut(page);
    await sleep(500);
    assert.deepEqual(await toasts(page), [SESSION_MESSAGE], 'рівно одне повідомлення');

    // Запит нової сесії затримується, доки вона не завершиться і не почнеться наступна.
    await signedIn(page, 's7@t.test');
    let held;
    await page.setRequestInterception(true);
    page.on('request', r => {
      if (r.isInterceptResolutionHandled()) return;
      if (!held && r.url().endsWith('/api/reports') && r.method() === 'GET') held = r;
      else r.continue();
    });
    await clickNav(page, 'Історія звітів');
    await until(() => held, 'перехоплення запиту GET /api/reports після переходу до «Історії звітів»');
    await logout(page);
    await assertSignedOut(page);
    await signedIn(page, 's7@t.test');
    await respond(held, 401, { error: 'Сеанс недійсний' });
    await sleep(700);
    assert.notEqual(await page.$('.sidebar'), null, 'нова сесія не завершилася');
    assert.equal(await meStatus(page), 200);
    assert.deepEqual(await toasts(page), [SESSION_MESSAGE], 'нових повідомлень немає');
    assert.deepEqual(page.errors, []);
    await ctx.close();
  });

  // Перехоплює перший запит, що відповідає match, і тримає його, доки тест сам не відповість.
  async function holdFirst(page, match) {
    const box = {};
    await page.setRequestInterception(true);
    page.on('request', r => {
      if (r.isInterceptResolutionHandled()) return;
      if (!box.request && r.method() === 'GET' && match(r.url())) box.request = r;
      else r.continue();
    });
    return what => until(() => box.request, what);
  }
  const bodyText = page => page.evaluate(() => document.body.textContent);
  const catalogCount = page => page.$eval('.nav-item .count-pill', e => e.textContent.trim());

  test('вихід очищає дані попереднього користувача: каталог A не видно Б навіть до завантаження його даних', async () => {
    const { ctx, page } = await newPage();
    await signedIn(page, 'user-a@t.test');
    await page.waitForFunction(n => document.body.textContent.includes(n), {}, A_TEMPLATE);
    await logout(page);
    await assertSignedOut(page);
    // Каталог Б затримується: поки його немає, на екрані не повинно лишитися нічого від A.
    const heldB = await holdFirst(page, url => url.endsWith('/api/templates'));
    await signedIn(page, 'user-b@t.test');
    const request = await heldB('запит каталогу користувача Б (GET /api/templates)');
    assert.ok(!(await bodyText(page)).includes(A_TEMPLATE), 'шаблон A не відображається');
    assert.equal(await catalogCount(page), '0', 'лічильник каталогу скинуто');
    await request.continue();
    await page.waitForSelector('.template-card');
    assert.ok(!(await bodyText(page)).includes(A_TEMPLATE));
    assert.equal(await catalogCount(page), '1', 'лише опублікований шаблон, доступний Б');
    assert.deepEqual(page.errors, []);
    await ctx.close();
  });

  test('запізніла успішна відповідь каталогу A не оновлює стан після входу Б', async () => {
    const { ctx, page } = await newPage();
    // Перший запит каталогу (сесія A) затримується до входу Б.
    const heldA = await holdFirst(page, url => url.endsWith('/api/templates'));
    await signedIn(page, 'user-a@t.test');
    const lateA = await heldA('запит каталогу користувача A (GET /api/templates)');
    await logout(page);
    await assertSignedOut(page);
    await signedIn(page, 'user-b@t.test');
    await page.waitForSelector('.template-card');
    // Відповідь, яку сервер дав би A, приходить уже в сесії Б.
    await respond(lateA, 200, { templates: [privateA] });
    await sleep(700);
    assert.ok(!(await bodyText(page)).includes(A_TEMPLATE), 'дані A не з’явилися в інтерфейсі Б');
    assert.equal(await catalogCount(page), '1');
    assert.equal((await page.$$('.template-card')).length, 1);
    assert.deepEqual(page.errors, []);
    await ctx.close();
  });

  test('запізніле відкриття шаблону A не переводить Б на сторінку генерації', async () => {
    const { ctx, page } = await newPage();
    await signedIn(page, 'user-a@t.test');
    await page.waitForFunction(n => document.body.textContent.includes(n), {}, A_TEMPLATE);
    // Відкриття шаблону A триває (параметри ще не надійшли), коли A виходить і входить Б.
    const heldParams = await holdFirst(page, url => url.endsWith(`/api/templates/${privateA.id}/parameters`));
    await page.evaluate(n => {
      const card = [...document.querySelectorAll('.template-card')].find(c => c.textContent.includes(n));
      card.querySelector('.template-footer button').click();
    }, A_TEMPLATE);
    const lateParams = await heldParams('запит параметрів шаблону A');
    await logout(page);
    await assertSignedOut(page);
    await signedIn(page, 'user-b@t.test');
    await page.waitForSelector('.template-card');
    await respond(lateParams, 200, { fields: [] });
    await sleep(700);
    const crumbs = await page.$eval('.breadcrumbs', e => e.textContent);
    assert.doesNotMatch(crumbs, /Генерація звіту/, 'Б лишається в каталозі');
    assert.match(crumbs, /Каталог шаблонів/);
    assert.ok(!(await bodyText(page)).includes(A_TEMPLATE));
    assert.deepEqual(page.errors, []);
    await ctx.close();
  });
});
