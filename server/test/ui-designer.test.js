// Браузер (P2-E): конструктор шаблонів і попередній перегляд незбережених змін. Production-збірка клієнта
// в тимчасовому каталозі ОС, справжній Chrome, ТЕСТОВА БД. Перевіряє: перегляд без збереження, debounce,
// захист від застарілих відповідей, колонки таблиці, валідацію по блоках, стабільні ключі блоків,
// захист від втрати змін, редактор HTML імпортованого шаблону, кілька розмірів екрана, відповідність PDF.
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
import { inspectPdf, findItem, findItems } from './support/pdfInspect.js';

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
const PX_TO_MM = 25.4 / 96;

describe('Браузер: конструктор і перегляд незбережених змін (P2-E)', { skip }, () => {
  let browser, apiServer, vite, work, admin, user, imported;
  before(async () => {
    await h.start();
    await h.resetDb();
    admin = await h.createUser('ds-admin@t.test', { role: 'admin' });
    user = await h.createUser('ds-user@t.test');
    await h.query(
      "INSERT INTO sales(document_no,customer,department,amount,sold_at) VALUES('SF-1','ТОВ «Весна»','Опт',5250,'2026-10-11'),('SF-2','ФОП Ковальчук','Роздріб',100,'2026-09-01')",
    );
    const form = new FormData();
    form.append('name', 'Імпортований акт');
    form.append(
      'file',
      new Blob(['<h2>Акт</h2><p>Для {{manager_name}}</p>'], { type: 'text/html' }),
      'akt.html',
    );
    imported = (await h.api('POST', '/api/templates/upload', { user: admin, body: form })).json.template;
    apiServer = h.app.listen(0, 'localhost');
    await new Promise(r => apiServer.once('listening', r));
    work = mkdtempSync(path.join(tmpdir(), 'reportgen-ui-ds-'));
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
      if (d.type() !== 'beforeunload') page.errors.push('системне вікно: ' + d.message());
      d.dismiss();
    });
    page.drafts = [];
    page.saves = 0;
    page.on('request', r => {
      if (r.method() === 'POST' && /\/api\/templates\/draft-preview$/.test(r.url()))
        page.drafts.push(r.postData());
      if (/\/api\/templates(\/[0-9a-f-]{36})?$/.test(r.url()) && ['POST', 'PUT'].includes(r.method()))
        page.saves++;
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
      await sleep(250);
    }
    await (await page.waitForSelector(`.sidebar ::-p-text(${label})`)).click();
    await sleep(400);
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
  const srcdoc = page =>
    page.$eval('.builder-preview .sheet-preview iframe', f => f.getAttribute('srcdoc')).catch(() => '');
  const waitPreview = (page, text, scope = '.builder-preview') =>
    page.waitForFunction(
      (s, t) =>
        (document.querySelector(s + ' .sheet-preview iframe')?.getAttribute('srcdoc') || '').includes(t),
      { timeout: 15000 },
      scope,
      text,
    );
  const shot = async (page, name, selector) => {
    if (!SHOTS) return;
    const el = selector && (await page.$(selector));
    await (el || page).screenshot({ path: path.join(SHOTS, name + '.png') });
  };
  // Очікування тексту повідомлення про помилку перегляду (текст лежить безпосередньо в .draft-error).
  const waitError = (page, text) =>
    page.waitForFunction(
      t => (document.querySelector('.builder-preview .draft-error')?.textContent || '').includes(t),
      { timeout: 10000 },
      text,
    );
  const overflow = page => page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  const textareas = page =>
    page.$$eval('.document-canvas .builder-block', bs =>
      bs.map(b => b.querySelector('textarea,input')?.value || ''),
    );
  const tab = async (page, label) => {
    await page.evaluate(
      l => [...document.querySelectorAll('.builder-tabs button')].find(b => b.textContent === l).click(),
      label,
    );
    await sleep(150);
  };
  const counts = async () =>
    (
      await h.query(
        'SELECT (SELECT count(*) FROM templates)::int t,(SELECT count(*) FROM reports)::int r,(SELECT max(updated_at) FROM templates) u',
      )
    ).rows[0];

  test('перегляд оновлюється без збереження; швидке введення — мінімум запитів; БД без змін', async () => {
    const before = await counts();
    const { page: p, ctx } = await session('ds-user@t.test');
    await go(p, 'Конструктор');
    await p.waitForSelector('.builder-panes-split');
    assert.deepEqual(await p.$$eval('.builder-tabs button', b => b.map(x => x.textContent)), [
      'Редагування',
      'Поруч',
      'Перегляд',
    ]);
    await waitPreview(p, 'Мій новий звіт');
    assert.match(await srcdoc(p), /<td>SF-1<\/td>/, 'дані з БД у перегляді');
    // Швидке введення 40 символів: запити лише після паузи.
    const startDrafts = p.drafts.length;
    await p.click('.document-canvas .builder-block:nth-child(2) textarea', { clickCount: 3 });
    await p.keyboard.press('Backspace');
    await p.type(
      '.document-canvas .builder-block:nth-child(2) textarea',
      'Звіт підготував {{manager_name}} — кирилиця ґєїі',
      { delay: 25 },
    );
    await waitPreview(p, 'Звіт підготував ‹manager_name› — кирилиця ґєїі');
    const during = p.drafts.length - startDrafts;
    assert.ok(during <= 2, `запитів під час швидкого введення: ${during}`);
    assert.match(await p.$eval('.unsaved-pill', e => e.textContent), /незбережені/);
    assert.match(await p.$eval('.draft-status', e => e.textContent), /Актуально/);
    await shot(p, 'p2e-split');
    assert.equal(p.saves, 0, 'перегляд не зберігає шаблон');
    assert.deepEqual(await counts(), before, 'шаблони й історія не змінилися');
    assert.deepEqual(p.errors, []);
    await ctx.close();
  });

  test('пізня відповідь застарілого запиту не перезаписує новіший перегляд', async () => {
    const { page: p, ctx } = await session('ds-user@t.test');
    await go(p, 'Конструктор');
    await waitPreview(p, 'Мій новий звіт');
    await p.setRequestInterception(true);
    p.on('request', async r => {
      if (r.isInterceptResolutionHandled()) return;
      if (
        r.method() === 'POST' &&
        /draft-preview$/.test(r.url()) &&
        String(r.postData()).includes('ПОВІЛЬНО')
      ) {
        await sleep(2500);
        try {
          await r.continue();
        } catch {}
        return;
      }
      try {
        await r.continue();
      } catch {}
    });
    await setValue(p, '.document-canvas .builder-block:nth-child(2) textarea', 'ПОВІЛЬНО');
    await sleep(900); // запит «ПОВІЛЬНО» вже відправлено й він «висить»
    await setValue(p, '.document-canvas .builder-block:nth-child(2) textarea', 'ШВИДКО');
    await waitPreview(p, 'ШВИДКО');
    await sleep(3200); // відповідь на старий запит (якби не була скасована) прийшла б тут
    const doc = await srcdoc(p);
    assert.ok(doc.includes('ШВИДКО') && !doc.includes('ПОВІЛЬНО'), 'показано новіший результат');
    assert.match(await p.$eval('.draft-status', e => e.textContent), /Актуально/);
    // P2-E.1: зміну скасовано (повернено показану версію) до приходу відповіді — пізня відповідь не застосовується.
    const shownBefore = await srcdoc(p);
    await setValue(p, '.document-canvas .builder-block:nth-child(2) textarea', 'ПОВІЛЬНО-2');
    await sleep(900);
    await setValue(p, '.document-canvas .builder-block:nth-child(2) textarea', 'ШВИДКО');
    await sleep(3200);
    assert.equal(
      await srcdoc(p),
      shownBefore,
      'показано актуальну версію, а не відповідь на скасовану зміну',
    );
    assert.match(await p.$eval('.draft-status', e => e.textContent), /Актуально/);
    assert.deepEqual(p.errors, []);
    await ctx.close();
  });

  test('P2-E.1: помилки сервера та 429 — зрозуміле повідомлення, автоматичне оновлення, повідомлення не «залипає»', async () => {
    const { page: p, ctx } = await session('ds-user@t.test');
    await go(p, 'Конструктор');
    await waitPreview(p, 'Мій новий звіт');
    const original = await p.$eval('.document-canvas .builder-block:nth-child(2) textarea', e => e.value);
    await p.setRequestInterception(true);
    const cors = {
      'Access-Control-Allow-Origin': ORIGIN,
      'Access-Control-Allow-Credentials': 'true',
      'Access-Control-Expose-Headers': 'Retry-After',
    };
    let limited = 0;
    p.on('request', async r => {
      if (r.isInterceptResolutionHandled()) return;
      const body = String(r.postData() || '');
      if (r.method() === 'POST' && /draft-preview$/.test(r.url())) {
        if (body.includes('ПОМИЛКА500'))
          return r.respond({
            status: 500,
            headers: cors,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Внутрішня помилка сервера' }),
          });
        if (body.includes('ЛІМІТ') && limited++ < 1)
          return r.respond({
            status: 429,
            headers: { ...cors, 'Retry-After': '1' },
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Забагато запитів' }),
          });
        if (body.includes('ЗАВЖДИ429'))
          return r.respond({
            status: 429,
            headers: { ...cors, 'Retry-After': '30' },
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Забагато запитів' }),
          });
      }
      try {
        await r.continue();
      } catch {}
    });
    const area = '.document-canvas .builder-block:nth-child(2) textarea';
    // 500: повідомлення, показано останню коректну версію (аркуш позначено застарілим).
    await setValue(p, area, 'ПОМИЛКА500');
    await waitError(p, 'Внутрішня помилка сервера');
    assert.match(
      await p.$eval('.builder-preview .draft-error', e => e.textContent),
      /Показано останню коректну версію/,
    );
    assert.equal(
      await p.$eval('.builder-preview .draft-sheet', e => e.classList.contains('draft-sheet-stale')),
      true,
    );
    // 429: повідомлення про автоматичне оновлення, потім перегляд оновлюється сам (без змін з боку користувача).
    await setValue(p, area, 'ЛІМІТ текст');
    await waitError(p, 'оновиться автоматично');
    await waitPreview(p, 'ЛІМІТ текст');
    await p.waitForFunction(() => !document.querySelector('.builder-preview .draft-error'), {
      timeout: 5000,
    });
    // Помилка для нової версії, потім повернення до вже показаної версії — повідомлення зникає.
    await setValue(p, area, 'ЗАВЖДИ429');
    await waitError(p, 'оновиться автоматично');
    await setValue(p, area, 'ЛІМІТ текст');
    await p
      .waitForFunction(() => !document.querySelector('.builder-preview .draft-error'), { timeout: 5000 })
      .catch(() => {});
    assert.equal(
      await p.$('.builder-preview .draft-error'),
      null,
      'повідомлення про помилку не лишається для актуального перегляду',
    );
    assert.match(await p.$eval('.draft-status', e => e.textContent), /Актуально/);
    await setValue(p, area, original);
    await waitPreview(p, 'Мій новий звіт');
    assert.deepEqual(p.errors, []);
    await ctx.close();
  });

  test('колонки таблиці, валідація по блоках, стабільні ключі, скасування видалення, збереження', async () => {
    const { page: p, ctx } = await session('ds-user@t.test');
    await go(p, 'Конструктор');
    await waitPreview(p, 'Мій новий звіт');
    await setValue(p, '.builder-sidebar input', 'Звіт P2-E');
    // Таблиця: додавання колонки (раніше новий рядок колонки ввести було неможливо).
    const tableBlock = '.document-canvas .builder-block:nth-child(4)';
    await p.evaluate(
      s =>
        [...document.querySelector(s).querySelectorAll('button')]
          .find(b => b.textContent.includes('Додати колонку'))
          .click(),
      tableBlock,
    );
    assert.equal(await p.$$eval(`${tableBlock} .column-row`, r => r.length), 4);
    await setValue(p, `${tableBlock} .column-row:nth-of-type(5) input[aria-label^="Підпис"]`, 'Підрозділ');
    await setValue(p, `${tableBlock} .column-row:nth-of-type(5) input[aria-label^="Ключ"]`, 'department');
    await waitPreview(p, '<th>Підрозділ</th>');
    assert.match(await srcdoc(p), /<td>Опт<\/td>/);
    // Некоректний ключ колонки — підсвічується конкретна колонка, перегляд не надсилається.
    await setValue(p, `${tableBlock} .column-row:nth-of-type(5) input[aria-label^="Ключ"]`, '1 bad');
    await p.waitForSelector(`${tableBlock}.block-invalid .column-row-invalid`);
    assert.match(
      await p.$eval(`${tableBlock} .field-error`, e => e.textContent),
      /^Блок 4, колонка 4: недопустимий ключ/,
    );
    assert.match(await p.$eval('.builder-preview .draft-error', e => e.textContent), /Перегляд недоступний/);
    const saves = p.saves;
    await p.click('.page-intro .btn:not(.btn-outline)');
    assert.match(await toast(p), /^Блок 4, колонка 4/);
    assert.equal(p.saves, saves, 'некоректний шаблон не надсилається на збереження');
    await setValue(p, `${tableBlock} .column-row:nth-of-type(5) input[aria-label^="Ключ"]`, 'department');
    // Стабільні ключі: переміщення блоку переносить його введений текст разом із ним.
    await setValue(p, '.document-canvas .builder-block:nth-child(2) textarea', 'Текст другого блоку');
    const before = await textareas(p);
    await p.click('.document-canvas .builder-block:nth-child(2) button[aria-label="Блок 2 вгору"]');
    const after = await textareas(p);
    assert.deepEqual(after, [before[1], before[0], ...before.slice(2)]);
    // Видалення блоку з можливістю повернути.
    await p.click('.document-canvas .builder-block:nth-child(1) button[aria-label="Прибрати блок 1"]');
    assert.equal((await textareas(p)).length, before.length - 1);
    await p.click('.undo-bar .plain-link');
    assert.deepEqual(await textareas(p), after);
    // Змінна з некоректною назвою — помилка конкретного блоку.
    await setValue(p, '.document-canvas .builder-block:nth-child(3) .variable-fields input', 'bad name');
    assert.match(
      await p.$eval('.document-canvas .builder-block:nth-child(3) .field-error', e => e.textContent),
      /^Блок 3: недопустима змінна/,
    );
    await setValue(p, '.document-canvas .builder-block:nth-child(3) .variable-fields input', 'user');
    await waitPreview(p, 'ds-user@t.test');
    // Перемикання вкладок не губить введене.
    const kept = await textareas(p);
    await tab(p, 'Перегляд');
    assert.equal(await p.$eval('.builder-canvas', e => e.hidden), true);
    await tab(p, 'Редагування');
    assert.deepEqual(await textareas(p), kept);
    assert.equal(await p.$eval('.builder-sidebar input', e => e.value), 'Звіт P2-E');
    await tab(p, 'Поруч');
    await shot(p, 'p2e-validation-fixed');
    // Збереження: на сервер не потрапляють клієнтські ідентифікатори.
    await p.click('.page-intro .btn:not(.btn-outline)');
    assert.equal(await toast(p), 'Шаблон збережено');
    const {
      rows: [t],
    } = await h.query("SELECT blocks FROM templates WHERE name='Звіт P2-E'");
    assert.ok(t, 'шаблон збережено');
    assert.doesNotMatch(JSON.stringify(t.blocks), /_id/);
    assert.equal(t.blocks.find(b => b.type === 'table').columns.at(-1).key, 'department');
    assert.deepEqual(p.errors, []);
    await ctx.close();
  });

  test('захист від втрати незбережених змін: переходи, вибір іншого шаблону, закриття вкладки', async () => {
    const { page: p, ctx } = await session('ds-user@t.test');
    await go(p, 'Конструктор');
    await waitPreview(p, 'Мій новий звіт');
    // Без змін — перехід без запитань.
    await go(p, 'Історія звітів');
    assert.equal(await p.$('.modal'), null);
    await go(p, 'Конструктор');
    await p.waitForSelector('.builder-sidebar');
    await setValue(p, '.builder-sidebar input', 'Незбережена назва');
    await go(p, 'Каталог шаблонів');
    await p.waitForSelector('.modal ::-p-text(Незбережені зміни)');
    await shot(p, 'p2e-unsaved', '.modal');
    await (await p.waitForSelector('.modal ::-p-text(Залишитися)')).click();
    await sleep(200);
    assert.equal(
      await p.$eval('.builder-sidebar input', e => e.value),
      'Незбережена назва',
      'зміни на місці',
    );
    // Вибір іншого шаблону в списку — теж із підтвердженням.
    const opts = await p.$$eval('.builder-sidebar select option', o => o.map(x => x.value).filter(Boolean));
    if (opts.length) {
      await setValue(p, '.builder-sidebar select', opts[0]);
      await p.waitForSelector('.modal ::-p-text(Незбережені зміни)');
      await (await p.waitForSelector('.modal ::-p-text(Залишитися)')).click();
      await sleep(200);
      assert.equal(await p.$eval('.builder-sidebar input', e => e.value), 'Незбережена назва');
    }
    // Закриття вкладки: браузер показує стандартне попередження beforeunload.
    let unload = null;
    p.removeAllListeners('dialog');
    p.on('dialog', async d => {
      unload = d.type();
      await d.dismiss();
    });
    await p.close({ runBeforeUnload: true });
    await sleep(500);
    assert.equal(unload, 'beforeunload');
    assert.equal(p.isClosed(), false, 'закриття скасовано');
    p.removeAllListeners('dialog');
    p.on('dialog', d => d.accept());
    await go(p, 'Каталог шаблонів');
    await (await p.waitForSelector('.modal ::-p-text(Вийти без збереження)')).click();
    await p.waitForSelector('.template-grid');
    assert.equal(
      (await h.query("SELECT count(*)::int n FROM templates WHERE name='Незбережена назва'")).rows[0].n,
      0,
    );
    await ctx.close();
  });

  test('редактор HTML імпортованого шаблону: перегляд незбереженого HTML (з очищенням), без змін у БД, підтвердження закриття', async () => {
    const {
      rows: [before],
    } = await h.query('SELECT content_html,updated_at FROM templates WHERE id=$1', [imported.id]);
    const { page: p, ctx } = await session('ds-admin@t.test');
    await go(p, 'Адміністрування');
    await p.waitForSelector('.templates-table');
    await p.$eval(`tr[data-template="Імпортований акт"]`, r =>
      [...r.querySelectorAll('button')].find(b => b.textContent === 'Редагувати').click(),
    );
    await p.waitForSelector('.modal .html-editor');
    await p.evaluate(() =>
      [...document.querySelectorAll('.modal button')]
        .find(b => b.textContent.includes('Перегляд без збереження'))
        .click(),
    );
    await waitPreview(p, 'Для ‹manager_name›', '.modal');
    // P2-E.1: у редакторі HTML запит надсилається лише через 1,5 с після останньої правки.
    const sentBefore = p.drafts.length;
    await setValue(p, '.modal .html-editor', '<h2>Проміжна правка</h2>');
    await sleep(1100);
    assert.equal(p.drafts.length, sentBefore, 'до 1,5 с після правки запиту немає');
    await setValue(
      p,
      '.modal .html-editor',
      '<h2>Новий акт</h2><p>Змінено для {{manager_name}}</p><script>parent.document.title="XSS"</script><img src="https://evil.example/x.png"><a href="javascript:alert(1)">лінк</a>',
    );
    await waitPreview(p, 'Змінено для ‹manager_name›', '.modal');
    const doc = await p.$eval('.modal .sheet-preview iframe', f => f.getAttribute('srcdoc'));
    const body = doc.split('<body>')[1];
    assert.doesNotMatch(
      body,
      /<script|evil\.example|javascript:/i,
      'перегляд очищено так само, як під час збереження',
    );
    assert.notEqual(await p.title(), 'XSS');
    assert.match(await p.$eval('.modal', e => e.innerText), /HTML змінено, не збережено/);
    await shot(p, 'p2e-html-editor', '.modal');
    // Закриття з незбереженими змінами — підтвердження; «Залишитися» зберігає введене.
    await p.click('.modal .modal-close');
    await p.waitForSelector('::-p-text(Якщо закрити вікно)');
    await (await p.waitForSelector('::-p-text(Залишитися)')).click();
    await sleep(200);
    assert.match(await p.$eval('.modal .html-editor', e => e.value), /Новий акт/);
    const {
      rows: [mid],
    } = await h.query('SELECT content_html,updated_at FROM templates WHERE id=$1', [imported.id]);
    assert.deepEqual(mid, before, 'шаблон не змінено до явного збереження');
    await p.click('.modal .modal-close');
    await (await p.waitForSelector('::-p-text(Вийти без збереження)')).click();
    await sleep(300);
    assert.equal(await p.$('.html-editor'), null);
    assert.deepEqual(p.errors, []);
    await ctx.close();
  });

  test('розміри екрана: 1024 px — вкладки без «Поруч»; 375 px — без горизонтальної прокрутки, перегляд і PDF працюють', async () => {
    for (const [width, height] of [
      [1024, 800],
      [375, 780],
    ]) {
      const { page: p, ctx } = await session('ds-user@t.test', {
        width,
        height,
        isMobile: width < 500,
        hasTouch: width < 500,
      });
      await go(p, 'Конструктор');
      await p.waitForSelector('.builder-tabs');
      assert.deepEqual(await p.$$eval('.builder-tabs button', b => b.map(x => x.textContent)), [
        'Редагування',
        'Перегляд',
      ]);
      assert.equal(
        await p.$eval('.builder-preview', e => e.hidden),
        true,
        'перегляд прихований у режимі редагування',
      );
      assert.equal(p.drafts.length, 0, 'у прихованому перегляді запитів немає');
      assert.equal(await overflow(p), false, `${width}px: без горизонтальної прокрутки (редагування)`);
      await shot(p, `p2e-${width}-edit`);
      await tab(p, 'Перегляд');
      await waitPreview(p, 'Мій новий звіт');
      assert.equal(await overflow(p), false, `${width}px: без горизонтальної прокрутки (перегляд)`);
      await shot(p, `p2e-${width}-preview`);
      await p.evaluate(() =>
        [...document.querySelectorAll('.segmented button')]
          .find(b => b.textContent === 'Сторінки PDF')
          .click(),
      );
      await p.waitForSelector('.draft-pdf', { timeout: 30000 });
      assert.match(await p.$eval('.draft-pdf', f => f.src), /^blob:/);
      assert.deepEqual(p.errors, []);
      await ctx.close();
    }
  });

  test('відповідність перегляду чернетки і PDF: переноси рядків, позиції колонок, відстані між рядками таблиці', async () => {
    const blocks = [
      { type: 'heading', content: 'Порівняння перегляду й PDF' },
      { type: 'text', content: 'Довгий абзац українською для перевірки переносів. '.repeat(14) },
      {
        type: 'table',
        columns: [
          { key: 'document_no', label: 'Документ' },
          { key: 'customer', label: 'Клієнт' },
          { key: 'amount', label: 'Сума' },
        ],
      },
    ];
    const html = (
      await h.api('POST', '/api/templates/draft-preview', { user, body: { name: 'Порівняння', blocks } })
    ).json.html;
    const pdfRes = await h.api('POST', '/api/templates/draft-pdf-preview', {
      user,
      body: { name: 'Порівняння', blocks },
    });
    assert.equal(pdfRes.status, 200, pdfRes.text);
    const pdf = await inspectPdf(pdfRes.buffer, { render: Boolean(SHOTS) });
    const page = await browser.newPage();
    // Як в iframe клієнта: аркуш шириною A4 зі скриптами, дозволеними CSP.
    await page.setViewport({ width: Math.round((210 / 25.4) * 96), height: 1123 });
    await page.setContent(html, { waitUntil: 'load' });
    const m = await page.evaluate(() => {
      const p = document.querySelector('p');
      const r = document.createRange();
      r.selectNodeContents(p);
      const lines = new Set([...r.getClientRects()].map(c => Math.round(c.top))).size;
      const th = [...document.querySelectorAll('th')].map(t => ({
        text: t.textContent,
        x: t.getBoundingClientRect().left + parseFloat(getComputedStyle(t).paddingLeft),
      }));
      const rows = [...document.querySelectorAll('tbody tr')].map(t => t.getBoundingClientRect().top);
      return { lines, th, rowGap: rows[1] - rows[0] };
    });
    const pdfLines = new Set(findItems(pdf, /Довгий|абзац|переносів/).map(i => Math.round(i.y * 10))).size;
    assert.equal(m.lines, pdfLines, `рядків абзацу: перегляд ${m.lines}, PDF ${pdfLines}`);
    for (const t of m.th)
      assert.ok(
        Math.abs(findItem(pdf, new RegExp(`^${t.text}$`)).x - t.x * PX_TO_MM) < 0.6,
        `колонка «${t.text}»`,
      );
    const r1 = findItem(pdf, /^SF-1$/),
      r2 = findItem(pdf, /^SF-2$/);
    assert.ok(
      Math.abs(r2.y - r1.y - m.rowGap * PX_TO_MM) < 0.4,
      `відстань між рядками: PDF ${(r2.y - r1.y).toFixed(2)} мм, перегляд ${(m.rowGap * PX_TO_MM).toFixed(2)} мм`,
    );
    if (SHOTS) {
      await page.screenshot({
        path: path.join(SHOTS, 'p2e-compare-preview.png'),
        clip: { x: 0, y: 0, width: Math.round((210 / 25.4) * 96), height: 1123 },
      });
      writeFileSync(path.join(SHOTS, 'p2e-compare-pdf.png'), pdf.pages[0].png);
    }
    await page.close();
  });
});
