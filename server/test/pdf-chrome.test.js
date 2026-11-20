// Тести з РЕАЛЬНИМ запуском Chrome (шлях з PUPPETEER_EXECUTABLE_PATH). БД не використовується.
// Якщо Chrome недоступний, тести пропускаються з поясненням.
import 'dotenv/config';
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createPdfRenderer } from '../src/pdf.js';
import { documentHtml, REPORT_CSP } from '../src/template.js';
import { HttpError } from '../src/errors.js';
import { chromeAvailable } from './support/harness.js';

const skip = chromeAvailable()
  ? false
  : 'Chrome недоступний: не задано або не знайдено PUPPETEER_EXECUTABLE_PATH';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const isPdf = buf => Buffer.from(buf).subarray(0, 5).toString() === '%PDF-';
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

describe('Генерація PDF з реальним Chrome', { skip }, () => {
  test('успішна генерація: коректний PDF, браузер закрито, процес завершено', async () => {
    const r = createPdfRenderer({
      maxConcurrent: 1,
      maxQueue: 1,
      queueTimeoutMs: 5000,
      renderTimeoutMs: 30000,
    });
    const pdf = await r.toPdf(simpleHtml);
    assert.ok(isPdf(pdf));
    const { openBrowsers, running, queued, lastPid } = r.stats();
    assert.deepEqual({ openBrowsers, running, queued }, { openBrowsers: 0, running: 0, queued: 0 });
    assert.ok(lastPid > 0);
    assert.ok(await waitFor(() => !alive(lastPid)), 'процес Chrome має завершитися');
  });

  test('конкурентні запити: не більше maxConcurrent браузерів одночасно, усі PDF сформовано', async () => {
    const r = createPdfRenderer({
      maxConcurrent: 2,
      maxQueue: 10,
      queueTimeoutMs: 60000,
      renderTimeoutMs: 30000,
    });
    let peak = 0,
      peakQueued = 0,
      done = false;
    const monitor = (async () => {
      while (!done) {
        const s = r.stats();
        peak = Math.max(peak, s.openBrowsers);
        peakQueued = Math.max(peakQueued, s.queued);
        await sleep(15);
      }
    })();
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) => r.toPdf(documentHtml(`<p>Звіт ${i}</p>`, 'Звіт ' + i))),
    );
    done = true;
    await monitor;
    assert.equal(results.length, 5);
    for (const pdf of results) assert.ok(isPdf(pdf));
    assert.ok(peak <= 2, `одночасно відкрито браузерів: ${peak}`);
    assert.ok(peak >= 1);
    assert.ok(peakQueued >= 1, 'частина запитів мала чекати в черзі');
    assert.equal(r.stats().openBrowsers, 0);
  });

  test('переповнення черги: зайві запити отримують 503, решта виконується', async () => {
    const r = createPdfRenderer({
      maxConcurrent: 1,
      maxQueue: 1,
      queueTimeoutMs: 60000,
      renderTimeoutMs: 30000,
    });
    const settled = await Promise.allSettled([r.toPdf(simpleHtml), r.toPdf(simpleHtml), r.toPdf(simpleHtml)]);
    assert.equal(settled.filter(s => s.status === 'fulfilled').length, 2);
    const rejected = settled.filter(s => s.status === 'rejected');
    assert.equal(rejected.length, 1);
    assert.ok(rejected[0].reason instanceof HttpError && rejected[0].reason.status === 503);
    assert.equal(r.stats().openBrowsers, 0);
  });

  test('тайм-аут під час запуску браузера: 503, браузер закривається після запуску', async () => {
    const r = createPdfRenderer({ maxConcurrent: 1, maxQueue: 1, queueTimeoutMs: 5000, renderTimeoutMs: 5 });
    await assert.rejects(
      r.toPdf(simpleHtml),
      err => err instanceof HttpError && err.status === 503 && /відведений час/.test(err.message),
    );
    assert.equal(r.stats().running, 0, 'слот звільнено одразу');
    assert.ok(
      await waitFor(() => r.stats().openBrowsers === 0),
      'браузер, запущений після тайм-ауту, закрито',
    );
    const pid = r.stats().lastPid;
    if (pid) assert.ok(await waitFor(() => !alive(pid)), 'процес Chrome завершено');
  });

  test('тайм-аут під час рендера важкого документа: 503, ресурси звільнено, наступний PDF формується', async () => {
    const rows = Array.from(
      { length: 60000 },
      (_, i) => `<tr><td>SF-${i}</td><td>Клієнт ${i}</td><td>${i}.00</td></tr>`,
    ).join('');
    const heavy = documentHtml(
      `<table><thead><tr><th>Документ</th><th>Клієнт</th><th>Сума</th></tr></thead><tbody>${rows}</tbody></table>`,
      'Важкий звіт',
    );
    const r = createPdfRenderer({
      maxConcurrent: 1,
      maxQueue: 1,
      queueTimeoutMs: 5000,
      renderTimeoutMs: 2500,
    });
    const started = Date.now();
    await assert.rejects(r.toPdf(heavy), err => err instanceof HttpError && err.status === 503);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 2500 + 7000, `тайм-аут спрацював за ${elapsed} мс`);
    assert.equal(r.stats().openBrowsers, 0, 'браузер закрито після тайм-ауту');
    const pid = r.stats().lastPid;
    assert.ok(await waitFor(() => !alive(pid)), 'процес Chrome завершено після тайм-ауту');
    const fast = createPdfRenderer({
      maxConcurrent: 1,
      maxQueue: 1,
      queueTimeoutMs: 5000,
      renderTimeoutMs: 30000,
    });
    assert.ok(isPdf(await fast.toPdf(simpleHtml)));
    assert.ok(
      isPdf(await r.toPdf(documentHtml('<p>x</p>', 'x'))),
      'після тайм-ауту той самий рендерер працює',
    );
  });

  describe('Блокування зовнішніх ресурсів (SSRF / витік даних)', () => {
    let server,
      hits = [],
      origin;
    before(async () => {
      server = http.createServer((req, res) => {
        hits.push(req.url);
        res.writeHead(200, { 'content-type': 'text/css' });
        res.end('body{color:red}');
      });
      await new Promise(r => server.listen(0, '127.0.0.1', r));
      origin = 'http://127.0.0.1:' + server.address().port;
    });
    after(() => server.close());
    const attack = () => `<html><head>
   <link rel="stylesheet" href="${origin}/css"><link rel="prefetch" href="${origin}/prefetch"><link rel="icon" href="${origin}/icon">
   <style>@import url("${origin}/import");body{background:url("${origin}/bg")}@font-face{font-family:x;src:url("${origin}/font")}</style>
   <meta http-equiv="refresh" content="0;url=${origin}/refresh"></head><body>
   <img src="${origin}/img"><iframe src="${origin}/iframe"></iframe><object data="${origin}/object"></object>
   <video poster="${origin}/poster" src="${origin}/video"></video><audio src="${origin}/audio"></audio>
   <script src="${origin}/script"></script><script>fetch("${origin}/fetch")</script>
   <form action="${origin}/form"><input type="image" src="${origin}/input"></form><p style="font-family:x">текст</p></body></html>`;

    test('сирий HTML (без санітизації і CSP): жодного запиту до зовнішнього сервера', async () => {
      hits = [];
      const r = createPdfRenderer({
        maxConcurrent: 1,
        maxQueue: 1,
        queueTimeoutMs: 5000,
        renderTimeoutMs: 30000,
      });
      assert.ok(isPdf(await r.toPdf(attack())));
      await sleep(300);
      assert.deepEqual(hits, []);
    });
    test('документ звіту містить CSP, що забороняє зовнішні ресурси', async () => {
      hits = [];
      const html = documentHtml(attack(), 'Звіт');
      assert.ok(html.includes(`content="${REPORT_CSP}"`));
      assert.match(REPORT_CSP, /default-src 'none'/);
      const r = createPdfRenderer({
        maxConcurrent: 1,
        maxQueue: 1,
        queueTimeoutMs: 5000,
        renderTimeoutMs: 30000,
      });
      assert.ok(isPdf(await r.toPdf(html)));
      await sleep(300);
      assert.deepEqual(hits, []);
    });
  });
});
