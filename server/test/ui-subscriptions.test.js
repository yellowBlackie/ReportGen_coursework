// Браузер (P2-D): сторінка «Розсилка» — створення, редагування, пауза, історія, видалення з підтвердженням,
// попередження «потребує уваги», ліміт, стани завантаження/помилки, мобільна ширина, розсилка зі сторінки генерації.
// Production-збірка клієнта в тимчасовому каталозі ОС; ТЕСТОВА БД; листи не надсилаються (планувальник не запускається).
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
import { kyivToUtc } from '../src/schedule.js';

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
const { runScheduledMail } = h.skip ? {} : await import('../src/scheduler.js');
const skip =
  h.skip ||
  (!chromeAvailable() && 'Chrome недоступний') ||
  (!existsSync(VITE) && 'не встановлено залежності клієнта (client/node_modules)');
const SHOTS = process.env.UI_SCREENSHOT_DIR;

describe('Браузер: сторінка «Розсилка» (P2-D)', { skip }, () => {
  let browser, apiServer, vite, work, admin, user, report, plain;
  before(async () => {
    await h.start();
    await h.resetDb();
    admin = await h.createUser('us-admin@t.test', { role: 'admin' });
    user = await h.createUser('us-user@t.test');
    await h.query(
      "INSERT INTO sales(document_no,customer,department,amount,sold_at) VALUES('SF-1','А','Опт',10,'2026-11-10'),('SF-2','Б','Роздріб',20,'2026-11-11')",
    );
    report = (
      await h.api('POST', '/api/templates', {
        user: admin,
        body: {
          name: 'Продажі за період',
          is_published: true,
          blocks: [
            { type: 'heading', content: 'Продажі' },
            { type: 'table', columns: [{ key: 'document_no', label: 'Документ' }] },
            { type: 'variable', content: 'grand_total', label: 'Разом' },
          ],
        },
      })
    ).json.template;
    plain = (
      await h.api('POST', '/api/templates', {
        user: admin,
        body: {
          name: 'Лист без дат',
          is_published: true,
          blocks: [{ type: 'text', content: 'Менеджер {{manager_name}}' }],
        },
      })
    ).json.template;
    apiServer = h.app.listen(0, 'localhost');
    await new Promise(r => apiServer.once('listening', r));
    work = mkdtempSync(path.join(tmpdir(), 'reportgen-ui-subs-'));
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

  async function session(email, viewport = { width: 1366, height: 900 }) {
    const ctx = await browser.createBrowserContext();
    const page = await ctx.newPage();
    page.errors = [];
    page.on('pageerror', e => page.errors.push(e.message));
    page.on('dialog', d => {
      page.errors.push('системне вікно');
      d.dismiss();
    });
    await page.setViewport(viewport);
    await page.goto(ORIGIN, { waitUntil: 'networkidle0' });
    await page.type('input[type=email]', email);
    await page.type('input[type=password]', PASSWORD);
    await Promise.all([page.keyboard.press('Enter'), page.waitForSelector('.sidebar', { timeout: 15000 })]);
    return { page, ctx };
  }
  const go = async (page, label) => {
    const mobile = await page
      .$eval('.mobile-menu', b => getComputedStyle(b).display !== 'none')
      .catch(() => false);
    if (mobile) {
      await page.click('.mobile-menu');
      await sleep(200);
    }
    await (await page.waitForSelector(`.sidebar ::-p-text(${label})`)).click();
    await sleep(400);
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
  const cards = page => page.$$eval('.sub-card', cs => cs.map(c => c.innerText));
  const setTime = (page, sel, value) =>
    page.$eval(
      sel,
      (e, v) => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(e, v);
        e.dispatchEvent(new Event('input', { bubbles: true }));
      },
      value,
    );
  // Повертає перелік елементів, що виходять за правий край екрана (порожній — горизонтальної прокрутки немає).
  const overflow = page =>
    page.evaluate(() =>
      document.documentElement.scrollWidth <= window.innerWidth + 1
        ? []
        : [...document.querySelectorAll('body *')]
            .filter(
              e =>
                e.getBoundingClientRect().right > window.innerWidth + 1 &&
                getComputedStyle(e).position !== 'fixed',
            )
            .slice(0, 8)
            .map(
              e =>
                e.tagName +
                '.' +
                String(e.className).slice(0, 40) +
                ':' +
                Math.round(e.getBoundingClientRect().right),
            ),
    );

  test('повний цикл: створення, редагування, пауза, історія, видалення з підтвердженням', async () => {
    const { page: p, ctx } = await session('us-user@t.test');
    await go(p, 'Розсилка');
    await p.waitForSelector('.sub-empty');
    assert.match(await p.$eval('.sub-empty', e => e.innerText), /Розсилок поки немає/);
    assert.match(await p.$eval('.panel-header p', e => e.textContent), /Підписок: 0 з 20/);
    await shot(p, 'p2d-empty');
    // Створення: перевірка форми на клієнті.
    await click(p, 'Нова розсилка', '.page-intro');
    await p.waitForSelector('.modal .sub-form');
    await click(p, 'Створити розсилку', '.modal');
    assert.match(await p.$eval('#sub-template_id-error', e => e.textContent), /Оберіть шаблон/);
    assert.equal(await toast(p), 'Оберіть шаблон');
    // Шаблон без фільтрів дат — доступні лише фіксовані параметри.
    await p.select('#sub-template', plain.id);
    await p.waitForSelector('#param-manager_name');
    assert.deepEqual(await p.$$eval('#sub-period option', os => os.map(o => o.disabled)), [
      false,
      true,
      true,
      true,
    ]);
    assert.match(await p.$eval('.modal', e => e.innerText), /немає фільтрів дат/);
    // Шаблон із датами: щомісяця 31-го о 18:30, попередній тиждень — поля дат приховуються.
    await p.select('#sub-template', report.id);
    await p.waitForSelector('#param-date_from');
    await p.select('#sub-frequency', 'monthly');
    await p.select('#sub-dom', '31');
    assert.match(await p.$eval('.modal', e => e.innerText), /немає 31-го числа.*останній день місяця/);
    await setTime(p, '#sub-time', '18:30');
    await p.select('#sub-period', 'previous_week');
    assert.equal(await p.$('#param-date_from'), null, 'для динамічного періоду поля дат не показуються');
    await p.select('#param-department', 'Опт');
    await shot(p, 'p2d-form', '.modal');
    await click(p, 'Створити розсилку', '.modal');
    assert.match(await toast(p), /^Розсилку створено\. Перший лист: /);
    assert.equal(await p.$('.modal'), null);
    let [card] = await cards(p);
    assert.match(card, /Продажі за період/);
    assert.match(card, /Активна/);
    assert.match(card, /Щомісяця, 31-го числа, о 18:30 \(у коротших місяцях — останнього дня\)/);
    assert.match(card, /Попередній тиждень/);
    assert.match(card, /18:30/);
    assert.match(card, /ще не було/);
    const {
      rows: [db],
    } = await h.query(
      'SELECT frequency,day_of_month,send_at,report_period,parameters FROM subscriptions WHERE user_id=$1',
      [user.id],
    );
    assert.deepEqual(
      [db.frequency, db.day_of_month, db.send_at.trim(), db.report_period, db.parameters],
      ['monthly', 31, '18:30', 'previous_week', { department: 'Опт' }],
    );
    // Редагування: щотижня в пʼятницю; поля попередньо заповнені.
    await click(p, 'Редагувати', '.sub-card');
    await p.waitForSelector('.modal .sub-form');
    assert.equal(await p.$eval('#sub-frequency', e => e.value), 'monthly');
    assert.equal(await p.$eval('#sub-time', e => e.value), '18:30');
    await p.waitForSelector('#param-department');
    assert.equal(await p.$eval('#param-department', e => e.value), 'Опт');
    await p.select('#sub-frequency', 'weekly');
    await p.select('#sub-dow', '5');
    await click(p, 'Зберегти зміни', '.modal');
    assert.match(await toast(p), /^Зміни збережено\. Наступний запуск: пт/);
    [card] = await cards(p);
    assert.match(card, /Щотижня, пʼятниця, о 18:30/);
    // Пауза й відновлення.
    await click(p, 'Призупинити', '.sub-card');
    assert.equal(await toast(p), 'Розсилку «Продажі за період» призупинено');
    [card] = await cards(p);
    assert.match(card, /Призупинено/);
    assert.match(card, /— \(призупинено\)/);
    await click(p, 'Відновити', '.sub-card');
    assert.equal(await toast(p), 'Розсилку «Продажі за період» відновлено');
    [card] = await cards(p);
    assert.match(card, /Активна/);
    // Історія надсилань.
    const {
      rows: [s],
    } = await h.query('SELECT id FROM subscriptions WHERE user_id=$1', [user.id]);
    await h.query(
      "INSERT INTO mail_logs(subscription_id,status,details,created_at) VALUES($1,'sent','',now()-interval '1 day'),($1,'retry','Тимчасовий збій SMTP (спроба 1 з 3)',now())",
      [s.id],
    );
    await click(p, 'Історія', '.sub-card');
    await p.waitForSelector('.sub-log li');
    const log = await p.$eval('.sub-log', e => e.innerText);
    assert.match(log, /Очікує повтору[\s\S]*Тимчасовий збій SMTP[\s\S]*Надіслано/);
    await shot(p, 'p2d-history', '.modal');
    await p.keyboard.press('Escape');
    await sleep(150);
    assert.equal(await p.$('.modal'), null, 'Esc закриває вікно');
    // Видалення з підтвердженням: скасування, потім підтвердження.
    await click(p, 'Видалити', '.sub-card');
    await p.waitForSelector('.modal');
    assert.match(await p.$eval('.modal', e => e.innerText), /буде видалено разом з історією/);
    await shot(p, 'p2d-delete', '.modal');
    await click(p, 'Скасувати', '.modal');
    assert.equal((await cards(p)).length, 1, 'скасування не видаляє');
    await click(p, 'Видалити', '.sub-card');
    await click(p, 'Видалити', '.modal .modal-actions');
    assert.equal(await toast(p), 'Розсилку «Продажі за період» видалено');
    await p.waitForSelector('.sub-empty');
    assert.equal((await h.query('SELECT count(*)::int n FROM mail_logs')).rows[0].n, 0);
    assert.deepEqual(p.errors, []);
    await ctx.close();
  });

  test('розсилка зі сторінки генерації: форма з обраним шаблоном і параметрами', async () => {
    const { page: p, ctx } = await session('us-user@t.test');
    await p.evaluate(() =>
      [...document.querySelectorAll('.template-card')]
        .find(c => c.querySelector('h3').textContent === 'Продажі за період')
        .querySelector('.template-footer button')
        .click(),
    );
    await p.waitForSelector('#param-date_from');
    await setTime(p, '#param-date_from', '2026-11-01');
    await click(p, 'Налаштувати автоматичну розсилку');
    await p.waitForSelector('.modal .sub-form');
    assert.equal(await p.$eval('#sub-template', e => e.value), report.id);
    await p.waitForSelector('.modal #param-date_from');
    assert.equal(await p.$eval('.modal #param-date_from', e => e.value), '2026-11-01');
    await p.select('#sub-frequency', 'daily');
    await click(p, 'Створити розсилку', '.modal');
    assert.match(await toast(p), /Розсилку створено.*розділі «Розсилка»/);
    const { rows } = await h.query('SELECT frequency,parameters FROM subscriptions WHERE user_id=$1', [
      user.id,
    ]);
    assert.deepEqual(
      rows.map(r => [r.frequency, r.parameters.date_from]),
      [['daily', '2026-11-01']],
    );
    assert.deepEqual(p.errors, []);
    await ctx.close();
  });

  test('попередження «потребує уваги», адміністратор бачить чужі підписки лише з паузою', async () => {
    await h.query('DELETE FROM subscriptions');
    const a = (
      await h.api('POST', '/api/subscriptions', {
        user,
        body: { template_id: report.id, frequency: 'weekly', report_period: 'previous_week' },
      })
    ).json.subscription;
    await h.query(
      `UPDATE templates SET parameter_settings='{"fields":{"date_to":{"hidden":true}}}' WHERE id=$1`,
      [report.id],
    );
    await h.api('POST', '/api/subscriptions', {
      user,
      body: { template_id: plain.id, frequency: 'daily', parameters: { manager_name: 'Іван' } },
    });
    await h.query('UPDATE templates SET is_published=false WHERE id=$1', [plain.id]);
    await h.query(
      "INSERT INTO mail_logs(subscription_id,status,details) VALUES($1,'config_error','Налаштування підписки потребують уваги: фільтр дат недоступний')",
      [a.id],
    );
    const { page: p, ctx } = await session('us-user@t.test');
    await go(p, 'Розсилка');
    await p.waitForSelector('.sub-card');
    const all = await cards(p);
    const dated = all.find(c => c.includes('Продажі за період')),
      unpublished = all.find(c => c.includes('Лист без дат'));
    assert.match(dated, /Потребує уваги/);
    assert.match(dated, /Налаштування потребують уваги/);
    assert.match(dated, /Помилка налаштувань/);
    assert.match(unpublished, /Шаблон зараз не опублікований/);
    assert.match(unpublished, /не заплановано — шаблон не опублікований/);
    assert.match(unpublished, /Потребує уваги/);
    await shot(p, 'p2d-attention');
    // Редагування неопублікованого недоступне; виправлення динамічної підписки — перехід на фіксовані параметри.
    const disabled = await p.$$eval('.sub-card', cs =>
      cs.map(c => [
        c.querySelector('h3').textContent,
        [...c.querySelectorAll('.tiny-action')].find(b => b.textContent === 'Редагувати').disabled,
      ]),
    );
    assert.deepEqual(Object.fromEntries(disabled), { 'Лист без дат': true, 'Продажі за період': false });
    await p.evaluate(() =>
      [...document.querySelectorAll('.sub-card')]
        .find(c => c.innerText.includes('Продажі за період'))
        .querySelector('.tiny-action')
        .click(),
    );
    await p.waitForSelector('.modal #sub-period');
    assert.equal(await p.$eval('#sub-period option[value=previous_week]', o => o.disabled), true);
    await p.select('#sub-period', 'fixed');
    await click(p, 'Зберегти зміни', '.modal');
    assert.match(await toast(p), /Зміни збережено/);
    assert.doesNotMatch(
      (await cards(p)).find(c => c.includes('Продажі за період')),
      /Налаштування потребують уваги/,
    );
    assert.deepEqual(p.errors, []);
    await ctx.close();
    // Адміністратор: бачить власника, може лише призупинити.
    const { page: ad, ctx: actx } = await session('us-admin@t.test');
    await go(ad, 'Розсилка');
    await ad.waitForSelector('.sub-card');
    const adminCards = await cards(ad);
    assert.ok(adminCards.every(c => c.includes('Власник: us-user@t.test')));
    const labels = await ad.$$eval('.sub-card .tiny-action', bs => bs.map(b => b.textContent.trim()));
    assert.ok(!labels.includes('Редагувати') && !labels.some(l => l.includes('Видалити')), labels.join(','));
    assert.deepEqual(ad.errors, []);
    await actx.close();
    await h.query(`UPDATE templates SET parameter_settings='{}',is_published=true WHERE id IN ($1,$2)`, [
      report.id,
      plain.id,
    ]);
  });

  test('ліміт 20 підписок: кнопка недоступна, пояснення в заголовку', async () => {
    await h.query('DELETE FROM subscriptions');
    for (let i = 0; i < 20; i++)
      assert.equal(
        (
          await h.api('POST', '/api/subscriptions', {
            user,
            body: { template_id: report.id, frequency: 'daily' },
          })
        ).status,
        201,
      );
    const { page: p, ctx } = await session('us-user@t.test');
    await go(p, 'Розсилка');
    await p.waitForSelector('.sub-card');
    assert.match(await p.$eval('.panel-header p', e => e.textContent), /Підписок: 20 з 20 — ліміт вичерпано/);
    assert.equal(await p.$eval('.page-intro .btn', b => b.disabled), true);
    await ctx.close();
    await h.query('DELETE FROM subscriptions');
  });

  test('стан помилки завантаження з повтором та стан завантаження', async () => {
    const { page: p, ctx } = await session('us-user@t.test');
    await p.setRequestInterception(true);
    let fail = 'network',
      delay = 0;
    const cors = { 'Access-Control-Allow-Origin': ORIGIN, 'Access-Control-Allow-Credentials': 'true' };
    p.on('request', async r => {
      if (r.url().endsWith('/api/subscriptions') && r.method() === 'GET') {
        if (fail === 'network') return r.abort('internetdisconnected');
        if (fail === 'server')
          return r.respond({
            status: 500,
            headers: cors,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Внутрішня помилка сервера' }),
          });
        if (delay) {
          await sleep(delay);
        }
      }
      r.continue();
    });
    await go(p, 'Розсилка');
    await p.waitForSelector('.sub-empty[role=alert]');
    assert.match(
      await p.$eval('.sub-empty[role=alert]', e => e.innerText),
      /Не вдалося завантажити розсилки: немає зв’язку із сервером/,
    );
    await shot(p, 'p2d-error');
    fail = 'server';
    await click(p, 'Спробувати ще раз');
    await p.waitForFunction(
      () =>
        /Внутрішня помилка сервера/.test(document.querySelector('.sub-empty[role=alert]')?.innerText || ''),
      { timeout: 10000 },
    );
    fail = false;
    delay = 800;
    await click(p, 'Спробувати ще раз');
    await p.waitForSelector('::-p-text(Завантаження розсилок…)', { timeout: 3000 });
    await p.waitForSelector('.sub-empty:not([role=alert])', { timeout: 10000 });
    assert.deepEqual(p.errors, []);
    await ctx.close();
  });

  test('P2-D.1: інтерфейс розрізняє тимчасовий збій SMTP, вичерпані повтори, помилку налаштувань і запуск у процесі', async () => {
    await h.query('DELETE FROM subscriptions');
    await h.query(`UPDATE templates SET parameter_settings='{}',is_published=true WHERE id IN ($1,$2)`, [
      report.id,
      plain.id,
    ]);
    const cfgTemplate = (
      await h.api('POST', '/api/templates', {
        user: admin,
        body: {
          name: 'Звіт із датами',
          is_published: true,
          blocks: [
            { type: 'table', columns: [{ key: 'document_no', label: 'Документ' }] },
            { type: 'variable', content: 'grand_total', label: 'Разом' },
          ],
        },
      })
    ).json.template;
    const mk = async body => {
      const r = await h.api('POST', '/api/subscriptions', { user, body: { frequency: 'daily', ...body } });
      assert.equal(r.status, 201, r.text);
      return r.json.subscription;
    };
    await mk({ template_id: plain.id, send_at: '12:00', parameters: { manager_name: 'Іван' } }); // тимчасовий збій, повтор очікується
    const exhausted = await mk({ template_id: report.id, send_at: '09:00' }); // тимчасові збої, повтори вичерпано
    await mk({ template_id: cfgTemplate.id, send_at: '09:00', report_period: 'previous_day' }); // помилка налаштувань
    await h.query(
      `UPDATE templates SET parameter_settings='{"fields":{"date_to":{"hidden":true}}}' WHERE id=$1`,
      [cfgTemplate.id],
    );
    // Справжній планувальник на тестовій БД; mock-транспорт завжди відповідає тимчасовою помилкою 421.
    const t = {
      calls: 0,
      async sendMail() {
        this.calls++;
        throw Object.assign(new Error('421 Service not available'), { responseCode: 421 });
      },
    };
    const pdf = async () => Buffer.from('%PDF-1.4 test');
    for (const [hh, mi] of [
      [8, 0],
      [9, 0],
      [9, 15],
      [10, 15],
      [12, 0],
    ])
      await runScheduledMail({ transport: t, renderPdf: pdf, now: kyivToUtc(2030, 1, 7, hh, mi) });
    assert.equal(t.calls, 4, '3 спроби для вичерпаної + 1 для тимчасової; помилка налаштувань — без SMTP');
    const { page: p, ctx } = await session('us-user@t.test');
    await go(p, 'Розсилка');
    await p.waitForSelector('.sub-card');
    const view = await p.$$eval('.sub-card', cs =>
      Object.fromEntries(
        cs.map(c => [
          c.querySelector('h3').textContent,
          {
            state: c.querySelector('.sub-card-head .status-label').textContent,
            attention: c.querySelector('.sub-attention')?.textContent || null,
            last: c.querySelector('.sub-meta div:nth-child(4) .status-label')?.textContent || null,
            next: c.querySelector('.sub-meta div:nth-child(3) dd').textContent,
            details: c.querySelector('.sub-last-details')?.textContent || null,
          },
        ]),
      ),
    );
    const temp = view['Лист без дат'],
      gone = view['Продажі за період'],
      cfg = view['Звіт із датами'];
    // Тимчасовий збій: жовтий стан «Повтор після збою», без попередження про налаштування.
    assert.deepEqual([temp.state, temp.last, temp.attention], ['Повтор після збою', 'Очікує повтору', null]);
    assert.match(temp.next, /повтор після збою SMTP/);
    assert.match(temp.details, /Тимчасовий збій SMTP \(спроба 1 з 3\)/);
    // Повтори вичерпано: помилка надсилання, але налаштування підписки в порядку — без «Потребує уваги».
    assert.deepEqual([gone.state, gone.last, gone.attention], ['Активна', 'Помилка надсилання', null]);
    assert.match(gone.details, /повтори вичерпано/);
    // Помилка конфігурації: «Потребує уваги» з поясненням, що змінити.
    assert.deepEqual([cfg.state, cfg.last], ['Потребує уваги', 'Помилка налаштувань']);
    assert.match(cfg.attention, /Налаштування потребують уваги.*Фіксовані параметри/);
    await shot(p, 'p2d1-statuses');
    // Запуск, що виконується зараз, позначається окремо.
    await h.query(
      "INSERT INTO mail_logs(subscription_id,status,details) VALUES($1,'processing','Формування звіту за запуск 2030-01-08 09:00 (спроба 1 з 3)')",
      [exhausted.id],
    );
    await go(p, 'Каталог шаблонів');
    await go(p, 'Розсилка');
    await p.waitForSelector('.sub-card');
    const forming = await p.$$eval(
      '.sub-card',
      cs =>
        cs
          .find(c => c.querySelector('h3').textContent === 'Продажі за період')
          .querySelector('.sub-meta div:nth-child(4) .status-label').textContent,
    );
    assert.equal(forming, 'Формується');
    assert.deepEqual(p.errors, []);
    await ctx.close();
    await h.query('DELETE FROM subscriptions');
    await h.query(`UPDATE templates SET parameter_settings='{}' WHERE id=$1`, [cfgTemplate.id]);
  });

  test('мобільна ширина 375 px: без горизонтальної прокрутки, форма й картки в одну колонку', async () => {
    await h.api('POST', '/api/subscriptions', {
      user,
      body: {
        template_id: report.id,
        frequency: 'monthly',
        day_of_month: 30,
        send_at: '07:15',
        report_period: 'previous_month',
      },
    });
    const { page: p, ctx } = await session('us-user@t.test', {
      width: 375,
      height: 780,
      isMobile: true,
      hasTouch: true,
    });
    await go(p, 'Розсилка');
    await p.waitForSelector('.sub-card');
    assert.deepEqual(await overflow(p), [], 'сторінка без горизонтальної прокрутки');
    const widths = await p.$eval('.sub-card', c => ({
      card: c.getBoundingClientRect().width,
      actions: [...c.querySelectorAll('.tiny-action')].map(b => b.getBoundingClientRect().right),
    }));
    assert.ok(
      widths.actions.every(r => r <= 375),
      'кнопки в межах екрана',
    );
    await shot(p, 'p2d-mobile');
    await click(p, 'Редагувати', '.sub-card');
    await p.waitForSelector('.modal .sub-form');
    assert.deepEqual(await overflow(p), []);
    const modal = await p.$eval('.modal', m => {
      const r = m.getBoundingClientRect();
      return {
        left: r.left,
        right: r.right,
        wide: [...m.querySelectorAll('*')]
          .filter(e => e.getBoundingClientRect().right > window.innerWidth)
          .slice(0, 6)
          .map(e => e.tagName + '#' + e.id + '.' + e.className + ':' + Math.round(e.scrollWidth)),
      };
    });
    assert.ok(modal.left >= 0 && modal.right <= 375, JSON.stringify(modal));
    await shot(p, 'p2d-mobile-form');
    assert.deepEqual(p.errors, []);
    await ctx.close();
  });
});
