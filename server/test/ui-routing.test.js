// Браузер: URL-маршрутизація клієнта (React Router). Production-збірка клієнта в тимчасовому каталозі ОС
// відкривається через vite preview — як і на хостингу, будь-яка адреса застосунку віддає index.html.
// Тестова БД, листи приймає локальний SMTP-сервер.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import puppeteer from 'puppeteer-core';
import { createHarness, chromeAvailable, PASSWORD } from './support/harness.js';
import { startSmtp } from './support/smtp.js';

const CLIENT_DIR = path.resolve(import.meta.dirname, '../../client');
const VITE = path.join(CLIENT_DIR, 'node_modules/vite/bin/vite.js');
const MISSING_ID = '00000000-0000-4000-8000-000000000000';
const freePort = () =>
  new Promise((res, rej) => {
    const s = net.createServer();
    s.once('error', rej);
    s.listen(0, 'localhost', () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
  });

// Vercel: /api проксується на сервер, наявні файли віддаються як є, решта адрес — index.html.
describe('vercel.json: прямі адреси застосунку після розгортання', () => {
  const { routes } = JSON.parse(readFileSync(path.join(CLIENT_DIR, 'vercel.json'), 'utf8'));
  // Vercel звіряє src з усім шляхом.
  const matches = (route, url) => new RegExp('^' + route.src + '$').test(url);
  const appPaths = [
    '/',
    '/history',
    '/subscriptions',
    '/profile',
    '/admin',
    '/designer',
    `/designer/${MISSING_ID}`,
    `/templates/${MISSING_ID}/generate`,
    '/no-such-page',
  ];
  test('запити /api ідуть на сервер раніше за будь-яке інше правило', () => {
    assert.equal(routes[0].src, '/api/(.*)');
    assert.match(routes[0].dest, /^https:\/\/.+\/api\/\$1$/);
    assert.ok(matches(routes[0], '/api/templates'));
  });
  test('маршрути застосунку отримують index.html, а файли збірки — ні', () => {
    const fallback = routes.at(-1);
    assert.equal(fallback.dest, '/index.html');
    assert.ok(
      routes.findIndex(r => r.handle === 'filesystem') < routes.length - 1,
      'спершу шукається наявний файл',
    );
    for (const url of appPaths) assert.ok(matches(fallback, url), url);
    assert.ok(!matches(fallback, '/assets/index-abc123.js'));
  });
});

const clientPort = await freePort();
const ORIGIN = `http://localhost:${clientPort}`;
const h = await createHarness({ FRONTEND_URL: ORIGIN, EMAIL_VERIFICATION_REQUIRED: 'true' });
const skip =
  h.skip ||
  (!chromeAvailable() && 'Chrome недоступний') ||
  (!existsSync(VITE) && 'не встановлено залежності клієнта (client/node_modules)');

describe('Браузер: URL-маршрутизація', { skip }, () => {
  let browser, apiServer, vite, work, smtp, published, own, foreignPrivate;
  before(async () => {
    smtp = await startSmtp();
    Object.assign(process.env, { SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.port) });
    await h.start();
    await h.resetDb();
    const admin = await h.createUser('rt-admin@t.test', { role: 'admin' });
    const user = await h.createUser('rt-user@t.test');
    const other = await h.createUser('rt-other@t.test');
    published = await h.createTemplate(admin, { published: true });
    own = await h.createTemplate(user);
    foreignPrivate = await h.createTemplate(other);
    await h.query('UPDATE templates SET name=$2 WHERE id=$1', [published.id, 'Публічний звіт продажів']);
    await h.query('UPDATE templates SET name=$2 WHERE id=$1', [own.id, 'Мій власний шаблон']);
    await h.query('UPDATE templates SET name=$2 WHERE id=$1', [foreignPrivate.id, 'Чужий приватний шаблон']);
    apiServer = h.app.listen(0, 'localhost');
    await new Promise(r => apiServer.once('listening', r));
    work = mkdtempSync(path.join(tmpdir(), 'reportgen-ui-rt-'));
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
    await smtp?.close();
    if (work) rmSync(work, { recursive: true, force: true });
  });

  async function open(url = '/', { width = 1366, height = 900 } = {}) {
    const ctx = await browser.createBrowserContext();
    const page = await ctx.newPage();
    page.errors = [];
    page.on('pageerror', e => page.errors.push(e.message));
    await page.setViewport({ width, height });
    await page.goto(ORIGIN + url, { waitUntil: 'networkidle0' });
    return { ctx, page };
  }
  async function login(page, email = 'rt-user@t.test') {
    await page.waitForSelector('form.auth-form input[type=password]');
    await page.type('input[type=email]', email);
    await page.type('input[type=password]', PASSWORD);
    await page.keyboard.press('Enter');
    await page.waitForSelector('.sidebar', { timeout: 15000 });
  }
  const pathOf = page => page.evaluate(() => location.pathname);
  const waitForPath = (page, p) => page.waitForFunction(p => location.pathname === p, {}, p);
  const waitForText = (page, t) => page.waitForFunction(t => document.body.innerText.includes(t), {}, t);
  const bodyText = page => page.evaluate(() => document.body.innerText);
  const activeNav = page => page.$eval('.nav-item.active', e => e.textContent);
  const breadcrumb = page => page.$eval('.breadcrumbs strong', e => e.textContent);
  const clickNav = (page, label) =>
    page.evaluate(
      l => [...document.querySelectorAll('.sidebar .nav-item')].find(a => a.textContent.includes(l)).click(),
      label,
    );
  const clickButton = (page, label) =>
    page.evaluate(
      l => [...document.querySelectorAll('button')].find(b => b.textContent.includes(l)).click(),
      label,
    );
  const back = page => page.evaluate(() => history.back());
  const forward = page => page.evaluate(() => history.forward());

  test('каталог → історія змінює URL без перезавантаження; «Назад», «Вперед» і F5 відновлюють розділ', async () => {
    const { ctx, page } = await open('/');
    await login(page);
    assert.equal(await pathOf(page), '/');
    assert.match(await activeNav(page), /Каталог шаблонів/);
    // Позначка зникла б разом зі сторінкою, якби перехід перезавантажив документ.
    await page.evaluate(() => (window.__sameDocument = true));
    await clickNav(page, 'Історія звітів');
    await waitForPath(page, '/history');
    await waitForText(page, 'Історія звітів');
    assert.match(await activeNav(page), /Історія звітів/);
    assert.equal(await breadcrumb(page), 'Історія звітів');
    assert.equal(await page.evaluate(() => window.__sameDocument), true, 'SPA-перехід без перезавантаження');
    await back(page);
    await waitForPath(page, '/');
    await page.waitForFunction(() => document.querySelector('h1')?.textContent === 'Каталог шаблонів');
    assert.match(await activeNav(page), /Каталог шаблонів/);
    await forward(page);
    await waitForPath(page, '/history');
    assert.match(await activeNav(page), /Історія звітів/);
    await page.reload({ waitUntil: 'networkidle0' });
    await page.waitForSelector('.sidebar');
    assert.equal(await pathOf(page), '/history');
    assert.equal(await breadcrumb(page), 'Історія звітів');
    assert.deepEqual(page.errors, []);
    await ctx.close();
  });

  test('пряме посилання на генерацію: після входу відкривається шаблон, F5 його не втрачає', async () => {
    const { ctx, page } = await open(`/templates/${published.id}/generate`);
    assert.equal(await page.$('.sidebar'), null, 'гість не бачить робочого простору');
    await login(page);
    assert.equal(await pathOf(page), `/templates/${published.id}/generate`);
    await waitForText(page, 'Публічний звіт продажів');
    assert.equal(await breadcrumb(page), 'Генерація звіту');
    assert.match(await activeNav(page), /Каталог шаблонів/);
    await clickButton(page, 'Попередній перегляд');
    await waitForText(page, 'Ширина й переноси як у PDF');
    await page.reload({ waitUntil: 'networkidle0' });
    await waitForText(page, 'Публічний звіт продажів');
    for (const label of ['Згенерувати PDF', 'Попередній перегляд', 'Сторінки PDF'])
      assert.ok((await bodyText(page)).includes(label), label);
    await page.click('.back-link');
    await waitForPath(page, '/');
    assert.deepEqual(page.errors, []);
    await ctx.close();
  });

  test('каталог відкриває генерацію за ID; чужий приватний і неіснуючий шаблони недоступні', async () => {
    const { ctx, page } = await open('/');
    await login(page);
    await page.waitForSelector('.template-card');
    await page.evaluate(name => {
      const card = [...document.querySelectorAll('.template-card')].find(c => c.textContent.includes(name));
      card.querySelector('.template-footer a').click();
    }, 'Мій власний шаблон');
    await waitForPath(page, `/templates/${own.id}/generate`);
    await waitForText(page, 'Мій власний шаблон');
    for (const id of [foreignPrivate.id, MISSING_ID]) {
      await page.goto(`${ORIGIN}/templates/${id}/generate`, { waitUntil: 'networkidle0' });
      await waitForText(page, 'Шаблон недоступний');
      const text = await bodyText(page);
      assert.ok(text.includes('Шаблон не знайдено'), 'повідомлення сервера');
      assert.ok(!text.includes('Чужий приватний шаблон'), 'назва чужого шаблону не розкривається');
      assert.ok(!text.includes('Згенерувати PDF'), 'форму генерації не показано');
    }
    assert.deepEqual(page.errors, []);
    await ctx.close();
  });

  test('конструктор за адресою /designer/:id відкриває власний шаблон; чужий — недоступний', async () => {
    const { ctx, page } = await open(`/designer/${own.id}`);
    await login(page);
    const nameField = () => page.$eval('.builder-sidebar input', e => e.value);
    await page.waitForFunction(
      () => document.querySelector('.builder-sidebar input')?.value === 'Мій власний шаблон',
    );
    assert.equal(await page.$eval('.builder-sidebar select', e => e.value), own.id);
    assert.match(await activeNav(page), /Конструктор/);
    await page.reload({ waitUntil: 'networkidle0' });
    await page.waitForFunction(
      () => document.querySelector('.builder-sidebar input')?.value === 'Мій власний шаблон',
    );
    // Вибір у списку змінює адресу, тож шаблон, який редагується, завжди відповідає URL.
    await page.select('.builder-sidebar select', '');
    await waitForPath(page, '/designer');
    await page.waitForFunction(
      () => document.querySelector('.builder-sidebar input')?.value === 'Новий шаблон звіту',
    );
    assert.equal(await nameField(), 'Новий шаблон звіту');
    await page.goto(`${ORIGIN}/designer/${published.id}`, { waitUntil: 'networkidle0' });
    await waitForText(page, 'Цей шаблон не можна редагувати в конструкторі.');
    assert.equal(await page.$('.builder-sidebar'), null);
    assert.deepEqual(page.errors, []);
    await ctx.close();
  });

  test('незбережені зміни: підтвердження для меню і кнопки «Назад»; «Залишитися» зберігає правки', async () => {
    const { ctx, page } = await open('/');
    await login(page);
    await clickNav(page, 'Конструктор');
    await waitForPath(page, '/designer');
    const field = await page.waitForSelector('.builder-sidebar input');
    await field.click({ count: 3 });
    await field.type('Незбережена назва');
    await page.waitForSelector('.unsaved-pill');
    const dialog = () => page.waitForFunction(() => document.body.innerText.includes('Незбережені зміни'));
    const noDialog = () =>
      page.waitForFunction(() => !document.body.innerText.includes('Вийти без збереження'));

    await clickNav(page, 'Історія звітів');
    await dialog();
    assert.equal(await pathOf(page), '/designer');
    await clickButton(page, 'Залишитися');
    await noDialog();
    assert.equal(await pathOf(page), '/designer');

    await back(page);
    await dialog();
    await waitForPath(page, '/designer');
    await clickButton(page, 'Залишитися');
    await noDialog();
    assert.equal(await page.$eval('.builder-sidebar input', e => e.value), 'Незбережена назва');

    await back(page);
    await dialog();
    await clickButton(page, 'Вийти без збереження');
    await waitForPath(page, '/');
    await page.waitForFunction(() => document.querySelector('h1')?.textContent === 'Каталог шаблонів');
    // Після збереження або без змін перехід підтвердження не потребує.
    await clickNav(page, 'Конструктор');
    await waitForPath(page, '/designer');
    await clickNav(page, 'Історія звітів');
    await waitForPath(page, '/history');
    assert.deepEqual(page.errors, []);
    await ctx.close();
  });

  test('приватні маршрути: гість бачить вхід, після входу та після завершення сесії відкривається та сама адреса', async () => {
    const { ctx, page } = await open('/history');
    assert.equal(await page.$('.sidebar'), null);
    assert.ok(!(await bodyText(page)).includes('Історія звітів'), 'захищений вміст не показано');
    await login(page);
    assert.equal(await pathOf(page), '/history');
    assert.equal(await breadcrumb(page), 'Історія звітів');
    // Сесію завершено на сервері (як після виходу на іншому пристрої).
    await h.query('UPDATE users SET token_version=token_version+1 WHERE email=$1', ['rt-user@t.test']);
    await page.reload({ waitUntil: 'networkidle0' });
    await page.waitForSelector('form.auth-form input[type=password]');
    assert.equal(await page.$('.sidebar'), null, 'після завершення сесії робочий простір прибрано');
    await login(page);
    assert.equal(await pathOf(page), '/history');
    // Свідомий вихід веде на головну, тож наступний вхід починається з каталогу.
    await page.click('.user-menu button[title="Вийти"]');
    await page.waitForSelector('form.auth-form input[type=password]');
    assert.equal(await pathOf(page), '/');
    await login(page);
    assert.equal(await breadcrumb(page), 'Каталог шаблонів');
    assert.deepEqual(page.errors, []);
    await ctx.close();
  });

  test('адміністрування: лише для ролі admin', async () => {
    const asUser = await open('/admin');
    await login(asUser.page);
    await waitForText(asUser.page, 'Сторінку не знайдено');
    const text = await bodyText(asUser.page);
    assert.ok(!text.includes('Панель керування'));
    assert.ok(!text.includes('Адміністрування'), 'пункту меню немає');
    await asUser.ctx.close();

    const asAdmin = await open('/admin');
    await login(asAdmin.page, 'rt-admin@t.test');
    await waitForText(asAdmin.page, 'Панель керування');
    assert.match(await activeNav(asAdmin.page), /Адміністрування/);
    assert.deepEqual([...asUser.page.errors, ...asAdmin.page.errors], []);
    await asAdmin.ctx.close();
  });

  test('підтвердження email: токен прибирається з адреси, після підтвердження й входу — запитана сторінка', async () => {
    const before = smtp.mails.length;
    const reg = await h.api('POST', '/api/auth/register', {
      body: { email: 'rt-new@t.test', password: PASSWORD },
    });
    assert.equal(reg.status, 201, reg.text);
    const token = /#verify=([\w-]{43})/.exec((await smtp.waitFor(before + 1)).body)?.[1];
    assert.ok(token, 'лист із посиланням надійшов');
    const { ctx, page } = await open(`/history#verify=${token}`);
    await page.waitForSelector('.verify-state input[type=password]');
    assert.equal(await page.evaluate(() => location.hash), '', 'токен прибрано з адреси');
    assert.equal(await pathOf(page), '/history');
    await page.type('.verify-state input[type=password]', PASSWORD);
    await page.keyboard.press('Enter');
    await waitForText(page, 'Email підтверджено');
    await clickButton(page, 'Перейти до входу');
    await login(page, 'rt-new@t.test');
    assert.equal(await pathOf(page), '/history');
    assert.equal(await breadcrumb(page), 'Історія звітів');
    assert.deepEqual(page.errors, []);
    await ctx.close();
  });

  test('логотип веде на головну; невідома адреса — сторінка 404 з переходом до каталогу', async () => {
    const { ctx, page } = await open('/no-such/page');
    await login(page);
    await waitForText(page, 'Адреса неправильна або сторінку було видалено.');
    assert.equal(await breadcrumb(page), 'Сторінку не знайдено');
    assert.equal(await page.$('.nav-item.active'), null, 'жоден пункт меню не активний');
    await page.click('.empty-state a');
    await waitForPath(page, '/');
    await clickNav(page, 'Мій профіль');
    await waitForPath(page, '/profile');
    await page.click('.brand-link');
    await waitForPath(page, '/');
    assert.match(await activeNav(page), /Каталог шаблонів/);
    assert.deepEqual(page.errors, []);
    await ctx.close();
  });

  test('мобільний екран 375×740: меню закривається після переходу, без горизонтального переповнення', async () => {
    const { ctx, page } = await open('/', { width: 375, height: 740 });
    await login(page);
    // Меню виїжджає з анімацією; клікати по ньому можна, коли воно повністю на екрані.
    const openMenu = async () => {
      await page.click('.mobile-menu');
      await page.waitForFunction(() => document.querySelector('.sidebar').getBoundingClientRect().left >= 0);
    };
    // Закрите меню повністю виїхало за край екрана і не перекриває кнопку меню.
    const menuClosed = () =>
      page.waitForFunction(() => {
        const sidebar = document.querySelector('.sidebar');
        return !sidebar.classList.contains('sidebar-open') && sidebar.getBoundingClientRect().right <= 0;
      });
    await openMenu();
    await (await page.waitForSelector('.sidebar ::-p-text(Історія звітів)')).click();
    await waitForPath(page, '/history');
    await menuClosed();
    await openMenu();
    await page.click('.brand-link');
    await waitForPath(page, '/');
    await menuClosed();
    for (const url of ['/', '/history', `/templates/${published.id}/generate`, '/no-such-page']) {
      await page.goto(ORIGIN + url, { waitUntil: 'networkidle0' });
      await page.waitForSelector('.sidebar');
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      assert.ok(overflow <= 0, `${url}: горизонтальне переповнення ${overflow}px`);
    }
    assert.deepEqual(page.errors, []);
    await ctx.close();
  });
});
