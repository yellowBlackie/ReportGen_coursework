// P2-D.1: аварійне завершення процесу планувальника після захоплення запуску, але до надсилання листа.
// Планувальник працює в окремому процесі, який примусово завершується на етапі генерації PDF або SMTP.
// Лише тестова БД і mock-транспорт: реальні листи не надсилаються.
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHarness } from './support/harness.js';
import { kyivToUtc } from '../src/schedule.js';

const h = await createHarness();
const { runScheduledMail } = h.skip ? {} : await import('../src/scheduler.js');
const WORKER = new URL('./support/crashWorker.mjs', import.meta.url);
const K = (y, m, d, hh, mi) => kyivToUtc(y, m, d, hh, mi);

// Запускає планувальник в окремому процесі й «аварійно» завершує його, щойно той дійде до етапу stage.
function crashAt(at, stage) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(WORKER), at.toISOString(), stage], {
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '',
      err = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('процес не дійшов до етапу ' + stage + ': ' + out + err));
    }, 30000);
    child.stdout.on('data', d => {
      out += d;
      if (out.includes('HANG')) {
        child.kill('SIGKILL');
      }
    });
    child.stderr.on('data', d => {
      err += d;
    });
    child.on('exit', () => {
      clearTimeout(timer);
      out.includes('HANG') ? resolve(out) : reject(new Error('процес завершився без аварії: ' + out + err));
    });
  });
}
function transport() {
  const sent = [];
  return {
    sent,
    async sendMail(m) {
      sent.push(m);
      return {};
    },
  };
}
const fakePdf = async () => Buffer.from('%PDF-1.4 test');

describe('Аварійне завершення планувальника (P2-D.1)', { skip: h.skip }, () => {
  let user,
    template,
    n = 0;
  before(() => h.start());
  after(() => h.stop());
  beforeEach(async () => {
    await h.resetDb();
    const admin = await h.createUser(`cr-admin${n}@t.test`, { role: 'admin' });
    user = await h.createUser(`cr-user${n++}@t.test`);
    template = await h.createTemplate(admin, { published: true });
  });
  async function subscribe(body = {}) {
    const r = await h.api('POST', '/api/subscriptions', {
      user,
      body: { template_id: template.id, frequency: 'daily', send_at: '09:00', ...body },
    });
    assert.equal(r.status, 201, r.text);
    return r.json.subscription;
  }
  const logs = async () => (await h.query('SELECT status,details FROM mail_logs ORDER BY created_at')).rows;
  const row = async id => (await h.query('SELECT * FROM subscriptions WHERE id=$1', [id])).rows[0];

  test('аварія під час генерації PDF: запуск фіксується, наступний тик повторює його один раз', async () => {
    const s = await subscribe({ report_period: 'previous_day' });
    const t = transport();
    await runScheduledMail({ transport: t, renderPdf: fakePdf, now: K(2026, 11, 18, 8, 0) });
    await crashAt(K(2026, 11, 18, 9, 0), 'render');
    // Стан після аварії: запуск не втрачено — у журналі є незавершений запис.
    const [mid] = await logs();
    assert.equal(mid?.status, 'processing', 'захоплений запуск зафіксовано в журналі');
    assert.match(mid.details, /2026-11-18 09:00/);
    // Перезапуск сервера: наступний тик відновлює запуск і надсилає рівно один лист за запланований слот.
    await runScheduledMail({ transport: t, renderPdf: fakePdf, now: K(2026, 11, 18, 9, 1) });
    await runScheduledMail({ transport: t, renderPdf: fakePdf, now: K(2026, 11, 18, 9, 2) });
    assert.equal(t.sent.length, 1);
    assert.match(t.sent[0].text, /17\.11\.2026 — 17\.11\.2026/, 'період — від запланованого слоту');
    const l = await logs();
    assert.deepEqual(
      l.map(x => x.status),
      ['retry', 'sent'],
    );
    assert.match(l[0].details, /перервано аварійним завершенням/);
    assert.match(l[1].details, /з 2-ї спроби/);
    assert.equal((await row(s.id)).next_run_at.toISOString(), K(2026, 11, 19, 9, 0).toISOString());
    await runScheduledMail({ transport: t, renderPdf: fakePdf, now: K(2026, 11, 19, 9, 0) });
    assert.equal(t.sent.length, 2, 'наступний плановий запуск — як звичайно');
  });

  test('аварія під час SMTP-надсилання: лист не повторюється (могли доставити), причина в журналі', async () => {
    const s = await subscribe();
    const t = transport();
    await runScheduledMail({ transport: t, renderPdf: fakePdf, now: K(2026, 11, 18, 8, 0) });
    await crashAt(K(2026, 11, 18, 9, 0), 'send');
    assert.equal((await logs())[0].status, 'sending');
    await runScheduledMail({ transport: t, renderPdf: fakePdf, now: K(2026, 11, 18, 9, 1) });
    await runScheduledMail({ transport: t, renderPdf: fakePdf, now: K(2026, 11, 18, 12, 0) });
    assert.equal(t.sent.length, 0, 'без повторного надсилання — уникаємо дубля');
    const [l] = await logs();
    assert.equal(l.status, 'error');
    assert.match(l.details, /невідомо, чи його доставлено/);
    assert.equal((await row(s.id)).next_run_at.toISOString(), K(2026, 11, 19, 9, 0).toISOString());
    await runScheduledMail({ transport: t, renderPdf: fakePdf, now: K(2026, 11, 19, 9, 0) });
    assert.equal(t.sent.length, 1);
  });

  test('повторні аварії не дають нескінченного циклу: не більше 3 спроб', async () => {
    await subscribe();
    const t = transport();
    await runScheduledMail({ transport: t, renderPdf: fakePdf, now: K(2026, 11, 18, 8, 0) });
    await crashAt(K(2026, 11, 18, 9, 0), 'render');
    await crashAt(K(2026, 11, 18, 9, 1), 'render');
    await crashAt(K(2026, 11, 18, 9, 2), 'render');
    await runScheduledMail({ transport: t, renderPdf: fakePdf, now: K(2026, 11, 18, 9, 3) });
    await runScheduledMail({ transport: t, renderPdf: fakePdf, now: K(2026, 11, 18, 10, 0) });
    assert.equal(t.sent.length, 0);
    const l = await logs();
    assert.deepEqual(
      l.map(x => x.status),
      ['retry', 'retry', 'error'],
    );
    assert.match(l[2].details, /спроб: 3, повтори вичерпано/);
  });

  test('після тривалого простою застарілий перерваний запуск не надсилається; далі — за розкладом', async () => {
    await subscribe();
    const t = transport();
    await runScheduledMail({ transport: t, renderPdf: fakePdf, now: K(2026, 11, 18, 8, 0) });
    await crashAt(K(2026, 11, 18, 9, 0), 'render');
    await runScheduledMail({ transport: t, renderPdf: fakePdf, now: K(2026, 11, 19, 10, 0) }); // сервер стартував через добу
    assert.equal(t.sent.length, 1, 'лише запуск 19.11, без запізнілого листа за 18.11');
    const l = await logs();
    assert.deepEqual(
      l.map(x => x.status),
      ['error', 'sent'],
    );
    assert.match(l[0].details, /перервано аварійним завершенням/);
  });

  test('підписку призупинено або видалено між аварією й перезапуском — повтору немає', async () => {
    const s = await subscribe();
    const t = transport();
    await runScheduledMail({ transport: t, renderPdf: fakePdf, now: K(2026, 11, 18, 8, 0) });
    await crashAt(K(2026, 11, 18, 9, 0), 'render');
    await h.api('PATCH', '/api/subscriptions/' + s.id, { user, body: { active: false } });
    await runScheduledMail({ transport: t, renderPdf: fakePdf, now: K(2026, 11, 18, 9, 1) });
    assert.equal(t.sent.length, 0);
    assert.equal((await logs())[0].status, 'error');
    const s2 = await subscribe();
    await runScheduledMail({ transport: t, renderPdf: fakePdf, now: K(2026, 11, 18, 10, 0) });
    await crashAt(K(2026, 11, 19, 9, 0), 'render');
    assert.equal((await h.api('DELETE', '/api/subscriptions/' + s2.id, { user })).status, 200);
    await runScheduledMail({ transport: t, renderPdf: fakePdf, now: K(2026, 11, 19, 9, 1) });
    assert.equal(t.sent.length, 0);
  });
});
