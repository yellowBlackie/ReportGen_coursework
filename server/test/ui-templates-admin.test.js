// Браузер (P2-C): повний сценарій адміністратора в таблиці шаблонів — пошук і фільтри, перегляд, редагування
// назви/опису, редагування HTML, заміна файлу, змінні, публікація, видалення в архів із підтвердженням,
// відновлення, відкриття шаблону конструктора; наслідки для користувача; мобільний вигляд.
// Production-збірка клієнта в тимчасовому каталозі ОС; ТЕСТОВА БД.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import puppeteer from 'puppeteer-core';
import { createHarness, chromeAvailable, PASSWORD } from './support/harness.js';
import { buildDocx } from './support/docx.js';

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

describe('Браузер: керування шаблонами в адмін-панелі', { skip }, () => {
  let browser, apiServer, vite, work, admin, user, act, draft, sub;
  before(async () => {
    await h.start();
    await h.resetDb();
    admin = await h.createUser('tm-admin@t.test', { role: 'admin' });
    user = await h.createUser('tm-user@t.test');
    await h.query(
      "INSERT INTO sales(document_no,customer,department,amount,sold_at) VALUES('SF-1','ТОВ Весна','Опт',100.5,'2026-10-05')",
    );
    const f = new FormData();
    f.append('name', 'Акт звірки');
    f.append('file', new Blob(['<h2>Акт №{{act_no}}</h2><p>Керівник: {{manager_name}}</p>']), 'act.html');
    act = (await h.api('POST', '/api/templates/upload', { user: admin, body: f })).json.template;
    await h.api('PUT', `/api/templates/${act.id}`, {
      user: admin,
      body: { is_published: true, description: 'Акт звірки з клієнтом' },
    });
    draft = (
      await h.api('POST', '/api/templates', {
        user,
        body: { name: 'Чернетка користувача', blocks: [{ type: 'text', content: 'Для {{manager_name}}' }] },
      })
    ).json.template;
    sub = (
      await h.api('POST', '/api/subscriptions', {
        user,
        body: { template_id: act.id, frequency: 'weekly', send_at: '09:00', parameters: { act_no: '1' } },
      })
    ).json.subscription;
    await h.query(
      "INSERT INTO reports(user_id,template_id,filename,parameters) VALUES($1,$2,'report-2026-11-01.pdf','{}')",
      [user.id, act.id],
    );
    apiServer = h.app.listen(0, 'localhost');
    await new Promise(r => apiServer.once('listening', r));
    work = mkdtempSync(path.join(tmpdir(), 'reportgen-ui-tm-'));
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

  async function session(email, width = 1366) {
    const ctx = await browser.createBrowserContext();
    const page = await ctx.newPage();
    page.errors = [];
    page.on('pageerror', e => page.errors.push(e.message));
    page.on('dialog', d => {
      page.errors.push('системне вікно: ' + d.message());
      d.dismiss();
    });
    await page.setViewport({ width, height: 900 });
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
  const toast = async page => {
    const el = await page.waitForSelector('.toast span', { timeout: 10000 });
    const t = await el.evaluate(e => e.textContent);
    await page.$eval('.toast button', b => b.click());
    await sleep(150);
    return t;
  };
  // Порядок рядків — за датою зміни; у тестах порівнюємо набір рядків.
  const rows = async page =>
    (await page.$$eval('.templates-table tbody tr', l => l.map(r => r.dataset.template))).sort();
  const rowText = (page, name) =>
    page.$eval(`tr[data-template="${name}"]`, r => r.innerText.replace(/\s+/g, ' '));
  const action = async (page, name, label) => {
    await page.$eval(
      `tr[data-template="${name}"]`,
      (r, l) => [...r.querySelectorAll('button')].find(b => b.textContent === l).click(),
      label,
    );
    await sleep(300);
  };
  const modalButton = async (page, label) => {
    await (await page.waitForSelector(`.modal ::-p-text(${label})`)).click();
  };
  const shot = async (page, name, selector) => {
    if (!SHOTS) return;
    const el = selector && (await page.$(selector));
    await (el || page).screenshot({ path: path.join(SHOTS, name + '.png') });
  };

  test('повний сценарій адміністратора', async () => {
    const { page: a, ctx } = await session('tm-admin@t.test');
    await go(a, 'Адміністрування');
    await a.waitForSelector('.templates-table');
    assert.deepEqual(await rows(a), ['Акт звірки', 'Чернетка користувача'].sort());
    const r1 = await rowText(a, 'Акт звірки');
    for (const s of [
      'Акт звірки з клієнтом',
      'tm-admin@t.test',
      'HTML',
      '{{act_no}}',
      '{{manager_name}}',
      'Опубліковано',
      'підписок: 1',
    ])
      assert.ok(r1.includes(s), 'рядок: ' + s);
    assert.ok((await rowText(a, 'Чернетка користувача')).includes('tm-user@t.test'));
    await shot(a, 'p2c-admin-table', '.templates-manager');
    // Пошук і фільтри.
    await setValue(a, '.manager-filters input[type=search]', 'чернетка');
    await sleep(200);
    assert.deepEqual(await rows(a), ['Чернетка користувача']);
    await setValue(a, '.manager-filters input[type=search]', '');
    await setValue(a, '.manager-filters label:nth-of-type(2) select', 'html');
    await sleep(200);
    assert.deepEqual(await rows(a), ['Акт звірки']);
    await setValue(a, '.manager-filters label:nth-of-type(2) select', '');
    await sleep(200);
    // Перегляд.
    await action(a, 'Акт звірки', 'Переглянути');
    await a.waitForSelector('.modal iframe[title="Вміст шаблону"]');
    await sleep(400);
    const meta = await a.$eval('.modal .template-meta-list', e => e.innerText.replace(/\s+/g, ' '));
    assert.match(meta, /Власник tm-admin@t\.test/);
    assert.match(meta, /Використання підписок: 1 \(активних 1\), звітів в історії: 1/);
    const frame = a.frames().find(f => f.name() === '' && f !== a.mainFrame());
    assert.match(await frame.evaluate(() => document.body.innerText), /Акт №\{\{act_no\}\}/);
    await shot(a, 'p2c-view');
    await a.keyboard.press('Escape');
    await sleep(200);
    assert.equal(await a.$('.modal'), null, 'Esc закриває вікно');
    // Редагування: назва й опис, HTML, заміна файлу.
    await action(a, 'Акт звірки', 'Редагувати');
    await a.waitForSelector('.modal .html-editor');
    await setValue(a, '.modal input:not([type=file])', 'Акт звірки (ред.)');
    await setValue(a, '.modal textarea:not(.html-editor)', 'Оновлений опис');
    await modalButton(a, 'Зберегти назву й опис');
    assert.equal(await toast(a), 'Назву та опис збережено');
    await setValue(
      a,
      '.modal .html-editor',
      '<h2>Акт №{{act_no}}</h2><p>Регіон: {{region}}</p><script>alert(1)</script>',
    );
    await modalButton(a, 'Зберегти HTML');
    assert.match(await toast(a), /HTML шаблону збережено/);
    assert.equal(
      await a.$eval('.modal .html-editor', e => e.value),
      '<h2>Акт №{{act_no}}</h2><p>Регіон: {{region}}</p>',
      'скрипт вилучено, редактор показує очищений вміст',
    );
    assert.match(
      await a.$eval('.modal', e => e.innerText),
      /Оригінальний DOCX не зберігається|Редагується очищений HTML/,
    );
    const docx = path.join(work, 'nova.docx');
    writeFileSync(docx, await buildDocx([{ style: 'Heading1', runs: ['Довідка для {{manager_name}}'] }]));
    await (await a.$('.modal input[type=file]')).uploadFile(docx);
    await modalButton(a, 'Замінити файл');
    assert.equal(await toast(a), 'Файл шаблону замінено');
    assert.match(
      await a.$eval('.modal', e => e.innerText),
      /Оригінальний DOCX не зберігається/,
      'після заміни шаблон став DOCX',
    );
    await shot(a, 'p2c-edit');
    await a.keyboard.press('Escape');
    await sleep(500);
    const r2 = await rowText(a, 'Акт звірки (ред.)');
    assert.ok(r2.includes('DOCX') && r2.includes('{{manager_name}}') && r2.includes('Оновлений опис'));
    // Змінні (редактор тегів P2-B у вікні).
    await action(a, 'Акт звірки (ред.)', 'Змінні');
    await a.waitForSelector('.modal .tag-table');
    await a.keyboard.press('Escape');
    await sleep(200);
    // Публікація.
    await action(a, 'Акт звірки (ред.)', 'Приховати');
    assert.match(await toast(a), /приховано з каталогу/);
    assert.ok((await rowText(a, 'Акт звірки (ред.)')).includes('Чернетка'));
    await action(a, 'Акт звірки (ред.)', 'Опублікувати');
    assert.match(await toast(a), /опубліковано/);
    // Видалення: підтвердження з наслідками; «Скасувати» нічого не змінює.
    await action(a, 'Акт звірки (ред.)', 'Видалити');
    await a.waitForSelector('.modal .consequences');
    const cons = await a.$eval('.modal .consequences', e => e.innerText.replace(/\s+/g, ' '));
    assert.match(cons, /буде призупинено 1 активних підписок \(1 корист\.\)/);
    assert.match(cons, /історія звітів зберігається \(записів: 1\)/);
    await shot(a, 'p2c-archive-confirm');
    await modalButton(a, 'Скасувати');
    await sleep(200);
    assert.equal(
      (await h.query('SELECT deleted_at FROM templates WHERE id=$1', [act.id])).rows[0].deleted_at,
      null,
    );
    await action(a, 'Акт звірки (ред.)', 'Видалити');
    await a.waitForSelector('.modal .consequences');
    await modalButton(a, 'Видалити в архів');
    assert.match(await toast(a), /переміщено в архів; призупинено підписок: 1/);
    assert.deepEqual(await rows(a), ['Чернетка користувача'], 'архівний шаблон приховано з активних');
    await setValue(a, '.manager-filters label:nth-of-type(3) select', 'archived');
    await sleep(200);
    assert.deepEqual(await rows(a), ['Акт звірки (ред.)']);
    assert.ok((await rowText(a, 'Акт звірки (ред.)')).includes('В архіві'));
    // Наслідки для користувача.
    const { page: u, ctx: uctx } = await session('tm-user@t.test');
    assert.ok(
      !(await u.$eval('#root', e => e.innerText)).includes('Акт звірки'),
      'архівний шаблон не в каталозі',
    );
    await go(u, 'Розсилка');
    // P2-D: картка підписки з позначкою архіву; відновити чи змінити розсилку архівного шаблону не можна.
    assert.match(
      await (await u.waitForSelector('.sub-card')).evaluate(e => e.innerText),
      /Шаблон перенесено в архів/,
    );
    const actions = Object.fromEntries(
      await u.$$eval('.sub-card .tiny-action', bs => bs.map(b => [b.textContent.trim(), b.disabled])),
    );
    assert.equal(actions['Відновити'], true, 'увімкнути розсилку архівного шаблону не можна');
    assert.equal(actions['Редагувати'], true);
    await go(u, 'Історія звітів');
    assert.match(await u.$eval('.simple-row', e => e.innerText), /Акт звірки \(ред\.\)\s*шаблон в архіві/);
    // Відновлення.
    await action(a, 'Акт звірки (ред.)', 'Відновити');
    assert.match(await toast(a), /відновлено як чернетку\. Підписки лишаються призупиненими/);
    assert.equal(
      (await h.query('SELECT active FROM subscriptions WHERE id=$1', [sub.id])).rows[0].active,
      false,
    );
    await setValue(a, '.manager-filters label:nth-of-type(3) select', 'active');
    await sleep(200);
    assert.ok((await rowText(a, 'Акт звірки (ред.)')).includes('Чернетка'));
    // Шаблон конструктора відкривається в конструкторі.
    await action(a, 'Чернетка користувача', 'Редагувати');
    await modalButton(a, 'Відкрити в конструкторі');
    await a.waitForSelector('.builder-sidebar');
    await sleep(600);
    assert.equal(await a.$eval('.builder-sidebar input', e => e.value), 'Чернетка користувача');
    assert.ok(
      await a.$('.page-intro ::-p-text(Видалити шаблон)'),
      'адміністратор може видалити шаблон з конструктора',
    );
    // Мобільний вигляд.
    await go(a, 'Каталог шаблонів');
    await a.setViewport({ width: 390, height: 844 });
    await sleep(300);
    await a.click('.mobile-menu');
    await sleep(300);
    await go(a, 'Адміністрування');
    await a.waitForSelector('.templates-table');
    assert.equal(
      await a.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
      0,
      'немає горизонтального прокручування сторінки',
    );
    await shot(a, 'p2c-mobile-table', '.templates-manager');
    await action(a, 'Акт звірки (ред.)', 'Видалити');
    await a.waitForSelector('.modal .consequences');
    const box = await a.$eval('.modal', e => {
      const r = e.getBoundingClientRect();
      return [r.left, r.right];
    });
    assert.ok(box[0] >= 0 && box[1] <= 390, 'вікно підтвердження вміщується на телефоні');
    await shot(a, 'p2c-mobile-confirm');
    await modalButton(a, 'Скасувати');
    assert.deepEqual(a.errors, []);
    assert.deepEqual(u.errors, []);
    await uctx.close();
    await ctx.close();
  });

  test('користувач видаляє власну чернетку з конструктора з підтвердженням', async () => {
    const { page: u, ctx } = await session('tm-user@t.test');
    await go(u, 'Конструктор');
    const opt = await u.$$eval('.builder-sidebar select option', l =>
      l.map(o => ({ v: o.value, t: o.textContent })),
    );
    await setValue(u, '.builder-sidebar select', opt.find(o => o.t === 'Чернетка користувача').v);
    await sleep(600);
    await (await u.waitForSelector('.page-intro ::-p-text(Видалити шаблон)')).click();
    await u.waitForSelector('.modal .consequences');
    await modalButton(u, 'Видалити в архів');
    assert.match(await toast(u), /переміщено в архів/);
    assert.ok((await h.query('SELECT deleted_at FROM templates WHERE id=$1', [draft.id])).rows[0].deleted_at);
    assert.ok(
      !(await u.$$eval('.builder-sidebar select option', l => l.map(o => o.textContent))).includes(
        'Чернетка користувача',
      ),
    );
    assert.deepEqual(u.errors, []);
    await ctx.close();
  });
});
