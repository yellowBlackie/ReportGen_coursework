// Тимчасова недоступність PostgreSQL: API повідомляє саме про недоступність БД (503 + Retry-After), а не про
// завершення сесії (401) чи «внутрішню помилку» (500); після відновлення робота триває без перезапуску,
// з'єднання пулу не «витікають». Недоступність імітується підміною адреси для НОВИХ з'єднань пулу на закритий
// порт і розривом наявних з'єднань тестової БД. Робоча БД не використовується.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { createHarness, PASSWORD } from './support/harness.js';

const h = await createHarness();
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function terminateTestConnections() {
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  try {
    assert.match((await c.query('SELECT current_database() AS d')).rows[0].d, /_test$/);
    await c.query(
      'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()',
    );
  } finally {
    await c.end();
  }
  await sleep(300);
}

describe('Недоступність БД: коректні відповіді API та відновлення', { skip: h.skip }, () => {
  let user, workingUrl;
  before(async () => {
    await h.start();
    await h.resetDb();
    user = await h.createUser('dbdown@t.test');
    workingUrl = h.pool.options.connectionString;
  });
  after(async () => {
    h.pool.options.connectionString = workingUrl;
    await h.stop();
  });
  const goDown = async () => {
    const down = new URL(workingUrl);
    down.hostname = '127.0.0.1';
    down.port = '1'; // закритий порт: ECONNREFUSED
    h.pool.options.connectionString = down.toString();
    await terminateTestConnections();
  };
  const goUp = () => {
    h.pool.options.connectionString = workingUrl;
  };

  test('БД недоступна: 503 з Retry-After (а не 401/500); health працює; після відновлення — 200', async () => {
    assert.equal((await h.api('GET', '/api/me', { user })).status, 200);
    await goDown();
    try {
      const me = await h.api('GET', '/api/me', { user });
      h.assertSafeError(me, 503);
      assert.ok(Number(me.headers.get('retry-after')) > 0, 'Retry-After');
      assert.match(me.json.error, /баз[аи] даних/i);
      const list = await h.api('GET', '/api/templates', { user });
      h.assertSafeError(list, 503);
      const login = await h.api('POST', '/api/auth/login', {
        body: { email: 'dbdown@t.test', password: PASSWORD },
      });
      h.assertSafeError(login, 503);
      // Без cookie відповідь, як і раніше, 401 — до БД запит не доходить.
      h.assertSafeError(await h.api('GET', '/api/me'), 401);
      assert.equal((await h.api('GET', '/api/health')).status, 200);
    } finally {
      goUp();
    }
    const me = await h.api('GET', '/api/me', { user });
    assert.equal(me.status, 200, 'робота відновилася без перезапуску');
    assert.equal(me.json.user.id, user.id);
  });

  test('недійсний токен за недоступної БД — як і раніше 401 (перевірка підпису не потребує БД)', async () => {
    await goDown();
    try {
      const r = await h.api('GET', '/api/me', { headers: { cookie: 'reportgen_session=not-a-jwt' } });
      h.assertSafeError(r, 401);
    } finally {
      goUp();
    }
  });

  test("з'єднання пулу звільняються: після серії невдалих запитів немає зайнятих і тих, що чекають", async () => {
    await goDown();
    try {
      const results = await Promise.all(
        Array.from({ length: 15 }, () => h.api('GET', '/api/templates', { user })),
      );
      for (const r of results) assert.equal(r.status, 503, r.text);
    } finally {
      goUp();
    }
    await sleep(100);
    assert.equal(h.pool.waitingCount, 0, 'немає запитів, що чекають на з’єднання');
    assert.equal(h.pool.totalCount - h.pool.idleCount, 0, 'усі видані з’єднання повернуто');
    const ok = await Promise.all(Array.from({ length: 15 }, () => h.api('GET', '/api/templates', { user })));
    for (const r of ok) assert.equal(r.status, 200, r.text);
    assert.ok(h.pool.totalCount <= 10, 'пул не перевищує max');
  });

  test('транзакція (withTransaction) під час недоступності: 503, після відновлення — працює', async () => {
    const admin = await h.createUser('dbdown-admin@t.test', { role: 'admin' });
    const template = await h.createTemplate(admin, { published: true });
    await goDown();
    try {
      // auth вже не пройде — перевіряємо прямий виклик withTransaction через шар БД.
      const { withTransaction } = await import('../src/db.js');
      await assert.rejects(
        withTransaction(c => c.query('SELECT 1')),
        err => ['ECONNREFUSED'].includes(err.code) || /connect/i.test(err.message),
      );
    } finally {
      goUp();
    }
    const r = await h.api('POST', '/api/subscriptions', {
      user,
      body: { template_id: template.id, frequency: 'daily', send_at: '09:00' },
    });
    assert.equal(r.status, 201, r.text);
  });
});
