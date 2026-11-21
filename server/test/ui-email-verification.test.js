// Браузер: екрани підтвердження email. Production-збірка клієнта в тимчасовому каталозі ОС; тестова БД,
// листи приймає локальний SMTP-сервер.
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
const h = await createHarness({ FRONTEND_URL: ORIGIN, EMAIL_VERIFICATION_REQUIRED: 'true' });
const skip =
  h.skip ||
  (!chromeAvailable() && 'Chrome недоступний') ||
  (!existsSync(VITE) && 'не встановлено залежності клієнта (client/node_modules)');
const tokenOf = mail => /#verify=([\w-]{43})/.exec(mail.body)?.[1];
const text = page => page.$eval('.auth-form-wrap', e => e.textContent);

describe('Браузер: підтвердження email', { skip }, () => {
  let browser, apiServer, vite, work, smtp;
  before(async () => {
    smtp = await startSmtp();
    Object.assign(process.env, { SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.port) });
    await h.start();
    await h.resetDb();
    apiServer = h.app.listen(0, 'localhost');
    await new Promise(r => apiServer.once('listening', r));
    work = mkdtempSync(path.join(tmpdir(), 'reportgen-ui-ev-'));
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

  async function newPage(width = 1366) {
    const ctx = await browser.createBrowserContext();
    const page = await ctx.newPage();
    page.errors = [];
    page.on('pageerror', e => page.errors.push(e.message));
    await page.setViewport({ width, height: 900 });
    return { page, ctx };
  }
  // Посилання з листа відкривається в новій вкладці, як із поштової програми.
  async function openLink(ctx, token, width = 1366) {
    const page = await ctx.newPage();
    page.errors = [];
    page.on('pageerror', e => page.errors.push(e.message));
    await page.setViewport({ width, height: 900 });
    await page.goto(`${ORIGIN}/#verify=${token}`, { waitUntil: 'networkidle0' });
    return page;
  }
  // На сторінці з посилання користувач вводить пароль, указаний під час реєстрації.
  async function confirm(page, password = PASSWORD) {
    await page.waitForSelector('.verify-state input[type=password]');
    await page.click('.verify-state input[type=password]', { count: 3 });
    await page.type('.verify-state input[type=password]', password);
    await page.keyboard.press('Enter');
  }
  const click = (page, label) =>
    page.evaluate(
      l => [...document.querySelectorAll('button')].find(b => b.textContent.includes(l)).click(),
      label,
    );

  test('реєстрація → «Перевірте пошту» з відліком → посилання → успіх → вхід', async () => {
    const { page: p, ctx } = await newPage();
    await p.goto(ORIGIN, { waitUntil: 'networkidle0' });
    await click(p, 'Створити');
    await p.type('input[type=email]', 'ui-new@t.test');
    await p.type('input[type=password]', PASSWORD);
    await p.keyboard.press('Enter');
    await p.waitForSelector('.verify-state h2');
    assert.match(await text(p), /Перевірте пошту/);
    assert.match(await text(p), /ui-new@t\.test/);
    const resend = await p.$eval('.verify-resend button', b => ({
      text: b.textContent,
      disabled: b.disabled,
    }));
    assert.match(resend.text, /через 0:(59|60)|через 1:00/);
    assert.equal(resend.disabled, true, 'до кінця відліку кнопка неактивна');
    assert.equal(await p.$('.sidebar'), null, 'сеанс не відкрито');

    const link = await openLink(ctx, tokenOf(await smtp.waitFor(1)));
    // Саме відкриття посилання (як це робить поштовий сканер) нічого не підтверджує.
    await link.waitForSelector('.verify-state input[type=password]');
    const { rows } = await h.query('SELECT email_verified FROM users WHERE email=$1', ['ui-new@t.test']);
    assert.equal(rows[0].email_verified, false);
    assert.equal(await link.evaluate(() => location.hash), '', 'токен прибрано з адреси');
    // Неправильний пароль — помилка під полем, посилання лишається чинним.
    await confirm(link, 'Wrong-password-1');
    await link.waitForSelector('#verify-error');
    assert.match(await link.$eval('#verify-error', e => e.textContent), /Неправильний пароль/);
    assert.equal(
      await link.$eval('.verify-state input[type=password]', i => i.getAttribute('aria-invalid')),
      'true',
    );
    await confirm(link);
    await link.waitForFunction(() => /Email підтверджено/.test(document.body.textContent));
    await click(link, 'Перейти до входу');
    await link.waitForSelector('form.auth-form input[type=password]');
    await link.type('input[type=email]', 'ui-new@t.test');
    await link.type('input[type=password]', PASSWORD);
    await link.keyboard.press('Enter');
    await link.waitForSelector('.sidebar', { timeout: 15000 });
    assert.deepEqual([...p.errors, ...link.errors], []);
    await ctx.close();
  });

  test('повторне використання посилання — «недійсне»; прострочене — пропозиція надіслати новий лист', async () => {
    const ctx = await browser.createBrowserContext();
    const used = await openLink(ctx, tokenOf(smtp.mails[0]), 390);
    await confirm(used);
    await used.waitForSelector('.verify-state [role=alert]');
    assert.match(await text(used), /недійсне або вже використане/);

    const before = smtp.mails.length;
    await h.api('POST', '/api/auth/register', { body: { email: 'ui-late@t.test', password: PASSWORD } });
    const token = tokenOf(await smtp.waitFor(before + 1));
    await h.query("UPDATE email_verifications SET expires_at=now()-interval '1 second'");
    const p = await openLink(ctx, token, 390);
    await confirm(p);
    await p.waitForFunction(() => /Посилання прострочене/.test(document.body.textContent));
    assert.equal(
      await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
      'без горизонтальної прокрутки на телефоні',
    );
    await h.query("UPDATE email_verifications SET last_sent_at=now()-interval '61 seconds'");
    await p.type('.verify-resend input[type=email]', 'ui-late@t.test');
    await click(p, 'Надіслати лист повторно');
    await p.waitForFunction(() => /новий лист уже надіслано/.test(document.body.textContent));
    assert.match(await p.$eval('.verify-resend button', b => b.textContent), /через/);
    await smtp.waitFor(before + 2);
    assert.deepEqual([...used.errors, ...p.errors], []);
    await ctx.close();
  });

  test('вхід без підтвердження показує екран із повторним надсиланням; збій SMTP — зрозуміле повідомлення', async () => {
    const { page: p, ctx } = await newPage();
    await p.goto(ORIGIN, { waitUntil: 'networkidle0' });
    await p.type('input[type=email]', 'ui-late@t.test');
    await p.type('input[type=password]', PASSWORD);
    await p.keyboard.press('Enter');
    await p.waitForFunction(() => /ще не підтверджено/.test(document.body.textContent));
    assert.equal(await p.$eval('.verify-resend button', b => b.disabled), false);
    await click(p, 'Повернутися до входу');
    await p.waitForSelector('form.auth-form input[type=password]');

    smtp.fail = true;
    await click(p, 'Створити');
    await p.click('input[type=email]', { count: 3 });
    await p.type('input[type=email]', 'ui-down@t.test');
    await p.type('input[type=password]', PASSWORD);
    await p.keyboard.press('Enter');
    await p.waitForSelector('.verify-state [role=alert]');
    assert.match(await text(p), /не вдалося надіслати/);
    smtp.fail = false;
    assert.deepEqual(p.errors, []);
    await ctx.close();
  });
});
