// Розрив неактивних з'єднань пулу (так поводиться Neon, коли обчислювальний вузол засинає після 5 хв простою,
// або PostgreSQL під час перезапуску): процес API не повинен завершуватися аварійно, наступні запити працюють.
// Лише тестова БД: розриваються тільки з'єднання тестової БД.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { createHarness } from './support/harness.js';

const h = await createHarness();
const sleep = ms => new Promise(r => setTimeout(r, ms));

describe("Стійкість пулу PostgreSQL до розриву з'єднань", { skip: h.skip }, () => {
  before(() => h.start());
  after(() => h.stop());

  test("розрив неактивних з'єднань не завершує процес; наступний запит API працює", async () => {
    // Кілька з'єднань у пулі, які після запитів лишаються неактивними.
    await Promise.all([1, 2, 3].map(() => h.pool.query('SELECT pg_sleep(0.05)')));
    assert.ok(h.pool.idleCount > 0, 'у пулі є неактивні з’єднання');
    const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await admin.connect();
    try {
      const db = (await admin.query('SELECT current_database() AS d')).rows[0].d;
      assert.match(db, /_test$/);
      const { rowCount } = await admin.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()',
      );
      assert.ok(rowCount > 0, 'з’єднання розірвано');
    } finally {
      await admin.end();
    }
    await sleep(500); // подія error на неактивних клієнтах пулу
    const health = await h.api('GET', '/api/health');
    assert.equal(health.status, 200);
    const r = await h.api('POST', '/api/auth/login', { body: { email: 'nobody@t.test', password: 'x' } });
    assert.equal(r.status, 401, 'запит до БД після розриву виконується (новим з’єднанням)');
  });

  test("розрив з'єднання планувальника (advisory-блокування) під час розсилки не завершує процес", async () => {
    const { runScheduledMail } = await import('../src/scheduler.js');
    const { kyivToUtc } = await import('../src/schedule.js');
    await h.resetDb();
    const admin = await h.createUser('dr-admin@t.test', { role: 'admin' });
    const user = await h.createUser('dr-user@t.test');
    const template = await h.createTemplate(admin, { published: true });
    const r = await h.api('POST', '/api/subscriptions', {
      user,
      body: { template_id: template.id, frequency: 'daily', send_at: '09:00' },
    });
    assert.equal(r.status, 201, r.text);
    const transport = {
      sent: 0,
      async sendMail() {
        this.sent++;
        return {};
      },
    };
    await runScheduledMail({
      transport,
      renderPdf: async () => Buffer.from('%PDF'),
      now: kyivToUtc(2026, 11, 18, 8, 0),
    });
    // Під час формування звіту сервер БД розриває всі інші з'єднання, зокрема з'єднання з advisory-блокуванням.
    const terminate = async () => {
      const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
      await c.connect();
      try {
        await c.query(
          'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()',
        );
      } finally {
        await c.end();
      }
      await sleep(300);
      return Buffer.from('%PDF');
    };
    await runScheduledMail({ transport, renderPdf: terminate, now: kyivToUtc(2026, 11, 18, 9, 0) });
    await sleep(300);
    // Процес живий, наступна перевірка працює (блокування звільнено разом із розірваним з'єднанням).
    await runScheduledMail({
      transport,
      renderPdf: async () => Buffer.from('%PDF'),
      now: kyivToUtc(2026, 11, 19, 9, 0),
    });
    assert.ok(transport.sent >= 1, `надіслано листів: ${transport.sent}`);
    assert.equal((await h.api('GET', '/api/health')).status, 200);
  });
});
