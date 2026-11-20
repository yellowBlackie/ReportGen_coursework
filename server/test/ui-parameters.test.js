// Наскрізний сценарій у браузері (P2-B): адміністратор завантажує шаблон → налаштовує теги → користувач відкриває
// шаблон → заповнює автоматично створену форму (з перевіркою помилок) → переглядає звіт → завантажує PDF,
// значення в якому відповідають введеним. Production-збірка клієнта в тимчасовому каталозі ОС; ТЕСТОВА БД.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import puppeteer from 'puppeteer-core';
import { createHarness, chromeAvailable, PASSWORD } from './support/harness.js';
import { inspectPdf } from './support/pdfInspect.js';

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
const TEMPLATE = `<h2 style="text-align:center">Акт звірки №{{act_no}}</h2><p>Керівник: {{manager_name}}</p><p>Регіон: {{region}}</p>
<p>Відділ: {{department}}, період {{period_start}} — {{period_end}}</p><table><thead><tr><th>Документ</th><th>Сума</th></tr></thead><tbody>{{#each rows}}<tr><td>{{document_no}}</td><td>{{amount}}</td></tr>{{/each}}</tbody></table><p>Разом: {{grand_total}} грн</p>`;

describe('Браузер: налаштування тегів адміністратором і динамічна форма користувача', { skip }, () => {
  let browser, apiServer, vite, work;
  before(async () => {
    await h.start();
    await h.resetDb();
    await h.createUser('tags-admin@t.test', { role: 'admin' });
    await h.createUser('tags-user@t.test');
    await h.query(`INSERT INTO sales(document_no,customer,department,amount,sold_at) VALUES
   ('SF-101','ТОВ «Весна»','Опт',1000.50,'2026-10-05'),('SF-102','ФОП Ковальчук','Роздріб',250,'2026-10-07'),('SF-103','ТОВ «Весна»','Опт',99,'2026-09-30')`);
    apiServer = h.app.listen(0, 'localhost');
    await new Promise(r => apiServer.once('listening', r));
    const apiUrl = `http://localhost:${apiServer.address().port}/api`;
    work = mkdtempSync(path.join(tmpdir(), 'reportgen-ui-params-'));
    const dist = path.join(work, 'dist');
    await promisify(execFile)(process.execPath, [VITE, 'build', '--outDir', dist, '--emptyOutDir'], {
      cwd: CLIENT_DIR,
      env: { ...process.env, VITE_API_URL: apiUrl },
    });
    vite = spawn(
      process.execPath,
      [
        VITE,
        'preview',
        '--outDir',
        dist,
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
  const setValue = (page, selector, value) =>
    page.$eval(
      selector,
      (el, v) => {
        const proto =
          el.tagName === 'TEXTAREA'
            ? HTMLTextAreaElement.prototype
            : el.tagName === 'SELECT'
              ? HTMLSelectElement.prototype
              : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);
        el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
      },
      value,
    );
  // UI_SCREENSHOT_DIR=<каталог> — зберегти знімки екранів для візуальної перевірки (поза проєктом).
  const shot = async (page, name) => {
    if (process.env.UI_SCREENSHOT_DIR)
      await page.screenshot({
        path: path.join(process.env.UI_SCREENSHOT_DIR, name + '.png'),
        fullPage: true,
      });
  };
  const toast = async page => {
    const el = await page.waitForSelector('.toast span', { timeout: 8000 });
    const t = await el.evaluate(e => e.textContent);
    await page.$eval('.toast button', b => b.click());
    await sleep(150);
    return t;
  };

  test('повний сценарій: завантаження → налаштування тегів → форма → перегляд → PDF', async () => {
    // ---- Адміністратор ----
    const { page: a, ctx: actx } = await session('tags-admin@t.test');
    await go(a, 'Адміністрування');
    const file = path.join(work, 'akt.html');
    writeFileSync(file, TEMPLATE);
    await setValue(a, 'input[placeholder="Наприклад, Акт виконаних робіт"]', 'Акт звірки');
    await (await a.$('input[type=file]')).uploadFile(file);
    await (await a.waitForSelector('.two-panel ::-p-text(Завантажити)')).click();
    assert.match(await toast(a), /Шаблон завантажено/);
    // Таблиця шаблонів адмін-панелі (P2-C): рядок шаблону й кнопки в колонці «Дії».
    await a.waitForSelector('tr[data-template="Акт звірки"]');
    const rowAction = label =>
      a.evaluate(l => {
        const row = document.querySelector('tr[data-template="Акт звірки"]');
        [...row.querySelectorAll('button')].find(b => b.textContent === l).click();
      }, label);
    assert.match(
      await a.$eval('tr[data-template="Акт звірки"]', r => r.innerText),
      /{{act_no}}/,
      'теги видно в таблиці',
    );
    await rowAction('Опублікувати');
    await toast(a);
    await rowAction('Змінні');
    await a.waitForSelector('.tag-table');
    const tags = await a.$$eval('.tag-table tbody tr td:first-child code', l => l.map(e => e.textContent));
    assert.deepEqual(tags, [
      '{{date_from}}',
      '{{date_to}}',
      '{{department}}',
      '{{act_no}}',
      '{{manager_name}}',
      '{{region}}',
    ]);
    const hints = await a.$eval('.tag-settings', e => e.innerText);
    assert.match(hints, /Системні теги[^\n]*\{\{grand_total\}\}/);
    assert.match(hints, /Поля рядків таблиці[^\n]*\{\{document_no\}\}/);
    await setValue(a, '[aria-label="Підпис manager_name"]', 'ПІБ керівника');
    await a.click(`[aria-label="Обов'язкове manager_name"]`);
    await setValue(a, '[aria-label="Підпис act_no"]', 'Номер акта');
    await setValue(a, '[aria-label="Тип act_no"]', 'number');
    await a.click(`[aria-label="Обов'язкове act_no"]`);
    await setValue(a, '[aria-label="Підпис region"]', 'Регіон');
    await setValue(a, '[aria-label="Тип region"]', 'select');
    await a.waitForSelector('[aria-label="Значення region"]');
    await setValue(a, '[aria-label="Значення region"]', 'Київ\nЛьвів\nОдеса');
    await setValue(a, '[aria-label="Підпис department"]', 'Відділ продажу');
    await shot(a, 'p2b-admin-tags');
    await (await a.waitForSelector('.tag-settings ::-p-text(Зберегти налаштування)')).click();
    assert.equal(await toast(a), 'Налаштування змінних збережено');
    assert.deepEqual(a.errors, []);
    await actx.close();

    // ---- Користувач ----
    const { page: u, ctx: uctx } = await session('tags-user@t.test');
    // Каталог завантажується окремим запитом після входу — чекаємо на картку шаблону.
    await u.waitForFunction(() =>
      [...document.querySelectorAll('.template-card')].some(c => c.innerText.includes('Акт звірки')),
    );
    const cards = await u.$$eval('.template-card', l => l.map(e => e.innerText));
    await (
      await u.$$('.template-card .template-footer button')
    )[cards.findIndex(c => c.includes('Акт звірки'))].click();
    await u.waitForSelector('#param-manager_name');
    const labels = await u.$$eval('.field-grid .param-label', l =>
      l.map(e => e.innerText.replace(/\s+/g, ' ').trim()),
    );
    assert.deepEqual(labels, [
      'Дата початку {{date_from}}',
      'Дата кінця {{date_to}}',
      'Відділ продажу {{department}}',
      'Номер акта * {{act_no}}',
      'ПІБ керівника * {{manager_name}}',
      'Регіон {{region}}',
    ]);
    assert.equal(await u.$eval('#param-date_from', e => e.type), 'date');
    assert.deepEqual(
      await u.$$eval('#param-department option', l => l.map(o => o.textContent)),
      ['Усі', 'Опт', 'Роздріб'],
      'підрозділи з бази',
    );
    assert.deepEqual(await u.$$eval('#param-region option', l => l.map(o => o.textContent)), [
      'Не вказано',
      'Київ',
      'Львів',
      'Одеса',
    ]);
    // Перевірка на клієнті: запит не надсилається, помилки показано біля полів.
    let reportRequests = 0;
    u.on('request', r => {
      if (/\/(preview|pdf|pdf-preview)$/.test(new URL(r.url()).pathname)) reportRequests++;
    });
    await (await u.$('.button-row ::-p-text(Попередній перегляд)')).click();
    assert.equal(await toast(u), 'Заповніть поле «Номер акта»');
    const errs = await u.$$eval('.field-error', l => l.map(e => e.textContent));
    assert.deepEqual(errs, ['Заповніть поле «Номер акта»', 'Заповніть поле «ПІБ керівника»']);
    assert.equal(await u.$eval('#param-act_no', e => e.getAttribute('aria-invalid')), 'true');
    await setValue(u, '#param-act_no', 'сімнадцять');
    await setValue(u, '#param-manager_name', 'Коваленко О.М.');
    await setValue(u, '#param-date_from', '2026-10-31');
    await setValue(u, '#param-date_to', '2026-10-01');
    await (await u.$('.button-row ::-p-text(Попередній перегляд)')).click();
    await toast(u);
    assert.deepEqual(await u.$$eval('.field-error', l => l.map(e => e.textContent)), [
      'Дата початку пізніше дати кінця',
      'Поле «Номер акта» має бути числом',
    ]);
    assert.equal(reportRequests, 0, 'некоректна форма не надсилається на сервер');
    await shot(u, 'p2b-user-form-errors');
    // Виправлення: помилки зникають при зміні поля.
    await setValue(u, '#param-act_no', '17');
    await setValue(u, '#param-date_from', '2026-10-01');
    await setValue(u, '#param-date_to', '2026-10-31');
    await setValue(u, '#param-department', 'Опт');
    await setValue(u, '#param-region', 'Львів');
    assert.equal((await u.$$('.field-error')).length, 0);
    await (await u.$('.button-row ::-p-text(Попередній перегляд)')).click();
    await u.waitForSelector('.sheet-preview iframe');
    await sleep(600);
    await shot(u, 'p2b-user-preview');
    await u.setViewport({ width: 390, height: 844 });
    await sleep(400);
    await shot(u, 'p2b-user-mobile');
    await u.setViewport({ width: 1366, height: 900 });
    await sleep(300);
    const frame = u.frames().find(f => f !== u.mainFrame());
    const previewText = await frame.evaluate(() => document.body.innerText);
    for (const s of [
      'Акт звірки №17',
      'Керівник: Коваленко О.М.',
      'Регіон: Львів',
      'Відділ: Опт, період 01.10.2026 — 31.10.2026',
      'SF-101',
      'Разом: 1000.50 грн',
    ])
      assert.ok(previewText.includes(s), 'перегляд: ' + s);
    assert.ok(
      !previewText.includes('SF-102') && !previewText.includes('SF-103'),
      'фільтри підрозділу й дат застосовано',
    );
    // Завантаження PDF.
    const cdp = await u.createCDPSession();
    await cdp.send('Browser.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: work,
      browserContextId: uctx.id,
    });
    await (await u.$('.button-row ::-p-text(Згенерувати PDF)')).click();
    let pdfFile;
    for (let i = 0; i < 100 && !pdfFile; i++) {
      pdfFile = readdirSync(work).find(f => f.endsWith('.pdf'));
      await sleep(200);
    }
    assert.ok(pdfFile, 'PDF завантажено');
    const pdf = await inspectPdf(readFileSync(path.join(work, pdfFile)));
    for (const s of [
      'Акт звірки №17',
      'Керівник: Коваленко О.М.',
      'Регіон: Львів',
      'Відділ: Опт, період 01.10.2026 — 31.10.2026',
      'SF-101',
      'Разом: 1000.50 грн',
    ])
      assert.ok(pdf.text.includes(s), 'PDF: ' + s);
    assert.ok(!pdf.text.includes('SF-102'));
    const hist = (await h.query('SELECT parameters FROM reports')).rows[0].parameters;
    assert.deepEqual(hist, {
      date_from: '2026-10-01',
      date_to: '2026-10-31',
      department: 'Опт',
      act_no: '17',
      manager_name: 'Коваленко О.М.',
      region: 'Львів',
    });
    assert.deepEqual(u.errors, [], 'помилки JavaScript');
    await uctx.close();
  });
});
