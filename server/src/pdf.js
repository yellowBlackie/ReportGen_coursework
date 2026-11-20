import puppeteer from 'puppeteer-core';
import { HttpError } from './errors.js';
import { CONTENT_WIDTH_PX, FIT_TABLES_SCRIPT } from './template.js';

// Захист від перевантаження: кожен PDF рендериться в окремому процесі Chrome, але одночасно
// працює не більше maxConcurrent процесів, а черга очікування обмежена за довжиною та часом.
const envInt = (name, fallback, min = 1) => {
  const n = Number.parseInt(process.env[name], 10);
  return Number.isFinite(n) && n >= min ? n : fallback;
};
export const PDF_DEFAULTS = {
  maxConcurrent: envInt('PDF_MAX_CONCURRENT', 2),
  maxQueue: envInt('PDF_MAX_QUEUE', 10, 0),
  queueTimeoutMs: envInt('PDF_QUEUE_TIMEOUT_MS', 20000),
  renderTimeoutMs: envInt('PDF_RENDER_TIMEOUT_MS', 30000),
};
const BUSY_MESSAGE = 'Сервер зайнятий формуванням інших звітів. Спробуйте ще раз за хвилину.';
const TIMEOUT_MESSAGE =
  'Не вдалося сформувати PDF за відведений час. Спробуйте зменшити період звіту або повторіть пізніше.';
const busy = () => Object.assign(new HttpError(503, BUSY_MESSAGE), { retryAfter: 30 });

// Простий семафор з обмеженою чергою (FIFO). Слот звільняється завжди — і після успіху, і після помилки.
export function createLimiter({ maxConcurrent, maxQueue, queueTimeoutMs }) {
  let running = 0;
  const queue = [];
  function startNext() {
    while (running < maxConcurrent && queue.length) {
      const job = queue.shift();
      clearTimeout(job.timer);
      running++;
      job.start();
    }
  }
  async function run(task) {
    if (running < maxConcurrent) running++;
    else {
      if (queue.length >= maxQueue) throw busy();
      await new Promise((resolve, reject) => {
        const job = { start: resolve };
        job.timer = setTimeout(() => {
          const index = queue.indexOf(job);
          if (index >= 0) queue.splice(index, 1);
          reject(busy());
        }, queueTimeoutMs);
        queue.push(job);
      });
    }
    try {
      return await task();
    } finally {
      running--;
      startNext();
    }
  }
  return { run, stats: () => ({ running, queued: queue.length }) };
}

function chromeExecutable() {
  const executablePath =
    process.env.PUPPETEER_EXECUTABLE_PATH || (process.platform === 'win32' ? undefined : '/usr/bin/chromium');
  if (!executablePath) throw new Error('Укажіть PUPPETEER_EXECUTABLE_PATH у server/.env (шлях до Chrome)');
  return executablePath;
}
// Другий рівень захисту від SSRF: увесь мережевий трафік Chrome (включно з loopback) спрямовується
// на неіснуючий проксі. Це блокує і ті запити, які не проходять через перехоплення Puppeteer
// (наприклад, <link rel="prefetch">). Перевірено тестом test/pdf-chrome.test.js.
const CHROME_ARGS = [
  '--disable-dev-shm-usage',
  '--disable-background-networking',
  '--disable-component-update',
  '--disable-default-apps',
  '--disable-extensions',
  '--disable-sync',
  '--no-first-run',
  '--no-default-browser-check',
  '--proxy-server=127.0.0.1:9',
  '--proxy-bypass-list=<-loopback>',
  // Менше пам'яті (важливо для 512 МБ на безкоштовному хостингу; виміряно: пік ≈ −40 %): друк PDF не використовує
  // GPU, а ізоляція сайтів зайва — у документі звіту вимкнено JavaScript і заблоковано мережу.
  '--disable-gpu',
  '--disable-software-rasterizer',
  '--renderer-process-limit=1',
  '--disable-features=site-per-process',
];

// Закриває браузер; якщо коректне закриття зависло — примусово завершує процес Chrome.
async function closeBrowser(browser) {
  const proc = browser.process();
  let timer;
  try {
    await Promise.race([
      browser.close(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('close timeout')), 5000);
      }),
    ]);
  } catch {
    proc?.kill('SIGKILL');
  } finally {
    clearTimeout(timer);
  }
}

async function renderPage(browser, html) {
  const page = await browser.newPage();
  await page.setJavaScriptEnabled(false);
  // Жодних мережевих запитів: дозволено лише сам документ (about:blank) і вбудовані data: URL.
  // Це захищає від SSRF і витоку даних через <img>, <link>, CSS url() тощо в шаблонах.
  await page.setRequestInterception(true);
  page.on('request', request => {
    const url = request.url();
    if (url === 'about:blank' || url.startsWith('data:')) request.continue();
    // Спроба перейти на іншу сторінку (meta refresh, iframe): 204 залишає браузер на поточному
    // документі, тож друк PDF не зривається, а зовнішній запит не виконується.
    else if (request.isNavigationRequest()) request.respond({ status: 204, body: '' });
    else request.abort('blockedbyclient');
  });
  // Розкладка як у друку: ширина вікна дорівнює ширині області вмісту A4, діють правила @media print.
  await page.setViewport({ width: CONTENT_WIDTH_PX, height: 1100 });
  await page.emulateMediaType('print');
  await page.setContent(html, { waitUntil: 'domcontentloaded', timeout: 0 });
  // Таблиці, що не вміщуються по ширині (довгі слова, багато колонок), інакше були б обрізані правим полем.
  // Скрипти сторінки вимкнені; ця перевірка виконується через DevTools і лише додає клас rg-fit.
  // Той самий код, що й у попередньому перегляді (template.js), — однакове рішення для широких таблиць.
  await page.evaluate(FIT_TABLES_SCRIPT);
  return page.pdf({ format: 'A4', printBackground: true, preferCSSPageSize: true, timeout: 0 });
}

export function createPdfRenderer(options = {}) {
  const config = { ...PDF_DEFAULTS, ...options };
  const limiter = createLimiter(config);
  const openBrowsers = new Set();
  let lastPid = null;

  async function renderOnce(html) {
    // Шлях визначається до створення таймера: якщо його не задано, помилка повертається одразу,
    // а не залишає активний таймер з необробленим rejection (у Node 22 це завершило б процес).
    const executablePath = chromeExecutable();
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new HttpError(503, TIMEOUT_MESSAGE)), config.renderTimeoutMs);
    });
    timeout.catch(() => {}); // rejection обробляється через Promise.race нижче; це лише страховка
    let browser = null;
    // Запуск браузера теж враховується в загальний тайм-аут.
    const launching = puppeteer
      .launch({
        executablePath,
        headless: true,
        timeout: config.renderTimeoutMs,
        args: process.env.CHROME_NO_SANDBOX === '1' ? [...CHROME_ARGS, '--no-sandbox'] : CHROME_ARGS,
      })
      .then(b => {
        browser = b;
        openBrowsers.add(b);
        lastPid = b.process()?.pid ?? null;
        return b;
      });
    try {
      const b = await Promise.race([launching, timeout]);
      return await Promise.race([renderPage(b, html), timeout]);
    } finally {
      clearTimeout(timer);
      // Якщо тайм-аут настав під час запуску, браузер закривається, щойно запуск завершиться.
      const release = async b => {
        await closeBrowser(b);
        openBrowsers.delete(b);
      };
      if (browser) await release(browser);
      else launching.then(release, () => {});
    }
  }

  return {
    toPdf: html => limiter.run(() => renderOnce(html)),
    stats: () => ({ ...limiter.stats(), openBrowsers: openBrowsers.size, lastPid }),
  };
}

const defaultRenderer = createPdfRenderer();
export const toPdf = html => defaultRenderer.toPdf(html);
export const pdfStats = () => defaultRenderer.stats();
