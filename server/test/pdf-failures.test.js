// Збої Chrome: не запускається, зависає під час запуску, аварійно завершується під час рендера.
// Перевіряється, що слот черги звільняється, процеси не залишаються, а Promise rejection не губляться.
// БД не використовується.
import 'dotenv/config';
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createPdfRenderer } from '../src/pdf.js';
import { documentHtml } from '../src/template.js';
import { HttpError } from '../src/errors.js';
import { chromeAvailable } from './support/harness.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const alive = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function waitFor(check, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await sleep(100);
  }
  return false;
}
const simpleHtml = documentHtml('<p>Тестовий звіт</p>', 'Звіт');
const fast = { maxConcurrent: 1, maxQueue: 1, queueTimeoutMs: 5000 };

// Будь-яка необроблена відмова Promise під час цих тестів — помилка.
const unhandled = [];
const onUnhandled = reason => unhandled.push(reason);
async function withEnv(vars, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe('Збої Chrome під час генерації PDF', () => {
  before(() => process.on('unhandledRejection', onUnhandled));
  after(async () => {
    await sleep(300);
    process.off('unhandledRejection', onUnhandled);
    assert.deepEqual(unhandled.map(String), [], 'не має бути необроблених Promise rejection');
  });

  test('шлях до Chrome не задано: помилка, слот звільнено, тайм-аут не спрацьовує пізніше', async () => {
    const r = createPdfRenderer({ ...fast, renderTimeoutMs: 200 });
    await withEnv({ PUPPETEER_EXECUTABLE_PATH: undefined }, async () => {
      if (process.platform !== 'win32') return; // на Linux є шлях за замовчуванням
      await assert.rejects(r.toPdf(simpleHtml), /PUPPETEER_EXECUTABLE_PATH/);
    });
    assert.deepEqual(
      { running: r.stats().running, queued: r.stats().queued, openBrowsers: r.stats().openBrowsers },
      { running: 0, queued: 0, openBrowsers: 0 },
    );
    await sleep(400); // довше за renderTimeoutMs: таймер не повинен лишитися активним
  });

  test('неіснуючий файл Chrome: помилка запуску, слот звільнено, наступний запит обробляється', async () => {
    const r = createPdfRenderer({ ...fast, renderTimeoutMs: 10000 });
    await withEnv({ PUPPETEER_EXECUTABLE_PATH: 'C:\\nonexistent\\chrome-missing.exe' }, async () => {
      await assert.rejects(r.toPdf(simpleHtml));
      await assert.rejects(r.toPdf(simpleHtml), 'другий запит теж отримує помилку, а не зависає в черзі');
    });
    assert.equal(r.stats().running, 0);
    assert.equal(r.stats().openBrowsers, 0);
  });

  const hangingExe =
    process.platform === 'win32' ? process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe' : '/bin/cat';
  test(
    '«Chrome» зависає під час запуску: 503 за тайм-аутом, процес завершено, слот звільнено',
    { skip: existsSync(hangingExe) ? false : 'немає виконуваного файлу для імітації' },
    async () => {
      // cmd.exe / cat не відкривають DevTools і просто чекають — так імітується завислий запуск браузера.
      const r = createPdfRenderer({ ...fast, renderTimeoutMs: 1500 });
      const started = Date.now();
      await withEnv({ PUPPETEER_EXECUTABLE_PATH: hangingExe }, async () => {
        await assert.rejects(r.toPdf(simpleHtml), err => err instanceof HttpError && err.status === 503);
      });
      assert.ok(Date.now() - started < 5000, 'відповідь не довше за тайм-аут з невеликим запасом');
      assert.equal(r.stats().running, 0, 'слот звільнено одразу після тайм-ауту');
      // puppeteer сам завершує процес після власного тайм-ауту запуску (renderTimeoutMs).
      await sleep(1500);
      assert.equal(r.stats().openBrowsers, 0);
    },
  );

  test(
    'Chrome аварійно завершується під час рендера: помилка, ресурси звільнено, наступний PDF формується',
    { skip: chromeAvailable() ? false : 'Chrome недоступний' },
    async () => {
      const rows = Array.from(
        { length: 60000 },
        (_, i) => `<tr><td>SF-${i}</td><td>Клієнт ${i}</td><td>${i}.00</td></tr>`,
      ).join('');
      const heavy = documentHtml(`<table><tbody>${rows}</tbody></table>`, 'Важкий звіт');
      const r = createPdfRenderer({ ...fast, renderTimeoutMs: 60000 });
      const pending = r.toPdf(heavy);
      assert.ok(await waitFor(() => r.stats().openBrowsers === 1), 'браузер запущено');
      const pid = r.stats().lastPid;
      await sleep(300);
      process.kill(pid, 'SIGKILL');
      await assert.rejects(pending);
      assert.equal(r.stats().running, 0);
      assert.equal(r.stats().openBrowsers, 0);
      assert.ok(await waitFor(() => !alive(pid)));
      const pdf = await r.toPdf(simpleHtml);
      assert.equal(Buffer.from(pdf).subarray(0, 5).toString(), '%PDF-');
    },
  );
});
