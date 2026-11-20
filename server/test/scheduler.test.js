// Планувальник розсилки (node-cron 4) і SMTP-код (Nodemailer 10) без реального надсилання листів:
// використовується mock-транспорт Nodemailer і локальний фіктивний SMTP-сервер на 127.0.0.1.
// Працює тільки з окремою тестовою БД.
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import nodemailer from 'nodemailer';
import { createHarness } from './support/harness.js';

const h = await createHarness();
const { runScheduledMail, startScheduler, kyivTime } = h.skip ? {} : await import('../src/scheduler.js');

const TUESDAY = { date: '2026-11-17', time: '09:00', weekday: 'Tue' };
const fakePdf = () => {
  const calls = [];
  const fn = async html => {
    calls.push(html);
    return Buffer.from('%PDF-1.4 test');
  };
  fn.calls = calls;
  return fn;
};
function mockTransport({ fail = false } = {}) {
  const sent = [];
  const real = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'unix' });
  return {
    sent,
    async sendMail(msg) {
      if (fail) throw new Error('SMTP connection refused');
      const info = await real.sendMail(msg);
      sent.push({ msg, raw: info.message.toString() });
      return info;
    },
  };
}
const logs = async () => (await h.query('SELECT status,details FROM mail_logs ORDER BY created_at')).rows;

// Мінімальний фіктивний SMTP-сервер: приймає лист і зберігає його в пам'яті.
function fakeSmtpServer() {
  const messages = [];
  const server = net.createServer(socket => {
    let data = false,
      buf = '',
      current = { rcpt: [] };
    socket.write('220 fake.test ESMTP\r\n');
    socket.on('data', chunk => {
      buf += chunk.toString('utf8');
      if (data) {
        const end = buf.indexOf('\r\n.\r\n');
        if (end < 0) return;
        current.body = buf.slice(0, end);
        messages.push(current);
        current = { rcpt: [] };
        buf = buf.slice(end + 5);
        data = false;
        socket.write('250 OK queued\r\n');
      }
      let i;
      while (!data && (i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (/^(EHLO|HELO)/i.test(line)) socket.write('250-fake.test\r\n250 8BITMIME\r\n');
        else if (/^MAIL FROM/i.test(line)) {
          current.from = line;
          socket.write('250 OK\r\n');
        } else if (/^RCPT TO/i.test(line)) {
          current.rcpt.push(line);
          socket.write('250 OK\r\n');
        } else if (/^DATA/i.test(line)) {
          data = true;
          socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
        } else if (/^QUIT/i.test(line)) {
          socket.end('221 Bye\r\n');
        } else socket.write('250 OK\r\n');
      }
    });
  });
  return { messages, server };
}

describe('Планувальник розсилки та SMTP', { skip: h.skip }, () => {
  let user,
    template,
    n = 0;
  before(() => h.start());
  after(() => h.stop());
  beforeEach(async () => {
    await h.resetDb();
    const admin = await h.createUser(`admin${n}@t.test`, { role: 'admin' });
    user = await h.createUser(`reader${n++}@t.test`);
    template = await h.createTemplate(admin, { published: true });
    await h.query(
      "INSERT INTO sales(document_no,customer,department,amount,sold_at) VALUES('SF-1','ТОВ Весна','Опт',5250,'2026-10-11')",
    );
  });
  async function subscribe({ frequency = 'daily', send_at = '09:00', owner = user } = {}) {
    const r = await h.api('POST', '/api/subscriptions', {
      user: owner,
      body: { template_id: template.id, frequency, send_at, parameters: { date_from: '2026-10-01' } },
    });
    assert.equal(r.status, 201, r.text);
    return r.json.subscription;
  }

  test('щоденна розсилка: лист із PDF-вкладенням через mock-транспорт, запис у журналі', async () => {
    const sub = await subscribe();
    const transport = mockTransport(),
      renderPdf = fakePdf();
    await runScheduledMail({ transport, renderPdf, now: TUESDAY });
    assert.deepEqual(await logs(), [{ status: 'sent', details: '' }]);
    assert.equal(transport.sent.length, 1);
    const { msg, raw } = transport.sent[0];
    assert.equal(msg.to, user.email);
    assert.equal(msg.subject, 'Звіт: Тестовий шаблон');
    assert.match(raw, /filename=report\.pdf/);
    assert.match(raw, /Content-Type: application\/pdf/);
    assert.match(raw, /^Subject: =\?UTF-8\?/m, 'тема з кирилицею закодована за RFC 2047');
    assert.equal(renderPdf.calls.length, 1);
    assert.match(renderPdf.calls[0], /5250\.00/, 'у PDF передано дані звіту з параметрами підписки');
    const { rows } = await h.query('SELECT last_run_key FROM subscriptions WHERE id=$1', [sub.id]);
    assert.equal(rows[0].last_run_key, '2026-11-17T09:00');
  });

  test('повторний запуск у ту саму хвилину не дублює лист', async () => {
    await subscribe();
    const transport = mockTransport();
    await runScheduledMail({ transport, renderPdf: fakePdf(), now: TUESDAY });
    await runScheduledMail({ transport, renderPdf: fakePdf(), now: TUESDAY });
    assert.equal(transport.sent.length, 1);
    assert.equal((await logs()).length, 1);
  });

  test('щотижнева розсилка відправляється лише в понеділок; інший час — без відправки', async () => {
    // P2-D: час у тесті рухається лише вперед (планувальник зберігає next_run_at і не повертається в минуле).
    await subscribe({ frequency: 'weekly' });
    const transport = mockTransport();
    await runScheduledMail({ transport, renderPdf: fakePdf(), now: TUESDAY });
    assert.equal(transport.sent.length, 0);
    await runScheduledMail({
      transport,
      renderPdf: fakePdf(),
      now: { date: '2026-11-23', time: '08:59', weekday: 'Mon' },
    });
    assert.equal(transport.sent.length, 0);
    await runScheduledMail({
      transport,
      renderPdf: fakePdf(),
      now: { date: '2026-11-23', time: '09:00', weekday: 'Mon' },
    });
    assert.equal(transport.sent.length, 1);
    await runScheduledMail({
      transport,
      renderPdf: fakePdf(),
      now: { date: '2026-11-23', time: '09:05', weekday: 'Mon' },
    });
    assert.equal(transport.sent.length, 1, 'без повторного надсилання');
  });

  test('заблокований користувач і призупинена підписка: лист не надсилається', async () => {
    const sub = await subscribe();
    const transport = mockTransport();
    await h.query('UPDATE users SET is_blocked=true WHERE id=$1', [user.id]);
    await runScheduledMail({ transport, renderPdf: fakePdf(), now: TUESDAY });
    assert.equal(transport.sent.length, 0);
    assert.deepEqual(
      await logs(),
      [{ status: 'skipped', details: 'Обліковий запис заблоковано — звіт не надіслано' }],
      'P2-D: заблокований акаунт — пропуск без повторів',
    );
    await h.query('UPDATE users SET is_blocked=false WHERE id=$1', [user.id]);
    await h.query('UPDATE subscriptions SET active=false WHERE id=$1', [sub.id]);
    await runScheduledMail({
      transport,
      renderPdf: fakePdf(),
      now: { ...TUESDAY, time: '09:00', date: '2026-11-18' },
    });
    assert.equal(transport.sent.length, 0);
  });

  test('помилки SMTP і генерації PDF записуються в журнал без падіння планувальника', async () => {
    await subscribe();
    await runScheduledMail({ transport: mockTransport({ fail: true }), renderPdf: fakePdf(), now: TUESDAY });
    await runScheduledMail({
      transport: mockTransport(),
      renderPdf: async () => {
        throw new Error('Chrome timeout');
      },
      now: { ...TUESDAY, date: '2026-11-18' },
    });
    assert.deepEqual(await logs(), [
      { status: 'error', details: 'SMTP connection refused' },
      { status: 'error', details: 'Chrome timeout' },
    ]);
  });

  test('без SMTP_HOST і без транспорту: помилка «SMTP not configured», лист не надсилається', async () => {
    await subscribe();
    const saved = process.env.SMTP_HOST;
    delete process.env.SMTP_HOST;
    try {
      await runScheduledMail({ renderPdf: fakePdf(), now: TUESDAY });
    } finally {
      if (saved !== undefined) process.env.SMTP_HOST = saved;
    }
    assert.deepEqual(await logs(), [{ status: 'error', details: 'SMTP not configured' }]);
  });

  test('справжній SMTP-транспорт Nodemailer 10 з налаштувань (локальний фіктивний сервер)', async () => {
    await subscribe();
    const { messages, server } = fakeSmtpServer();
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const saved = { ...process.env };
    Object.assign(process.env, {
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String(server.address().port),
      SMTP_USER: '',
      SMTP_PASS: '',
      SMTP_FROM: 'ReportGen <reports@example.test>',
    });
    try {
      await runScheduledMail({ renderPdf: fakePdf(), now: TUESDAY });
    } finally {
      for (const k of ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM']) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
      server.close();
    }
    assert.deepEqual(await logs(), [{ status: 'sent', details: '' }]);
    assert.equal(messages.length, 1);
    assert.match(messages[0].from, /reports@example\.test/);
    assert.match(messages[0].rcpt[0], new RegExp(user.email.replace('.', '\\.')));
    assert.match(messages[0].body, /filename=report\.pdf/);
  });

  test('node-cron 4: startScheduler створює запущену задачу з наступним запуском протягом хвилини', async () => {
    const task = startScheduler();
    try {
      assert.equal(typeof task.stop, 'function');
      const next = task.getNextRun();
      assert.ok(next instanceof Date);
      const delta = next.getTime() - Date.now();
      assert.ok(delta > 0 && delta <= 60000, `наступний запуск через ${delta} мс`);
      assert.match(String(await task.getStatus()), /idle|running|scheduled/);
    } finally {
      await task.stop();
    }
    assert.equal(await task.getStatus(), 'stopped');
  });

  test('kyivTime повертає дату, час і день тижня за Києвом', () => {
    assert.deepEqual(kyivTime(new Date('2026-11-16T07:05:00Z')), {
      date: '2026-11-16',
      time: '09:05',
      weekday: 'Mon',
    });
    assert.deepEqual(kyivTime(new Date('2026-07-01T21:30:00Z')), {
      date: '2026-07-02',
      time: '00:30',
      weekday: 'Thu',
    });
  });
});
