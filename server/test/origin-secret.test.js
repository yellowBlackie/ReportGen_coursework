// Прямий доступ до Render в обхід Vercel: із ORIGIN_SECRET запити без секретного заголовка відхиляються,
// тож підроблений X-Forwarded-For не допомагає обійти ліміти. Лише тестова БД.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from './support/harness.js';

const SECRET = 'origin-secret-for-tests-only-0123456789abcdef';
const h = await createHarness({ TRUST_PROXY: '2', ORIGIN_SECRET: SECRET });

describe('Секретний заголовок Vercel → Render', { skip: h.skip }, () => {
  before(() => h.start());
  after(() => h.stop());
  const login = headers =>
    h.api('POST', '/api/auth/login', {
      body: { email: 'nobody@t.test', password: 'Wrong-password-1' },
      headers,
    });

  test('без секрету або з неправильним — 403 для будь-якого маршруту API', async () => {
    for (const headers of [{}, { 'x-origin-secret': 'wrong' }, { 'x-origin-secret': SECRET + 'x' }]) {
      h.assertSafeError(await login(headers), 403);
      h.assertSafeError(await h.api('GET', '/api/me', { headers }), 403);
    }
  });

  test('/api/health доступний без секрету (перевірка Render і зовнішній пінг)', async () => {
    assert.equal((await h.api('GET', '/api/health')).status, 200);
  });

  test('з правильним секретом запит обробляється як звичайно', async () => {
    assert.equal((await login({ 'x-origin-secret': SECRET })).status, 401);
  });

  test('підроблена ліва частина X-Forwarded-For не дає обійти ліміт: рахується адреса, яку додав Vercel', async () => {
    // «підробка клієнта, відвідувач (додав Vercel), вихідна адреса Vercel (додав Render)».
    const attempt = i =>
      login({ 'x-origin-secret': SECRET, 'x-forwarded-for': `10.0.0.${i}, 198.51.100.50, 76.76.21.21` });
    let last;
    for (let i = 0; i < 51; i++) last = await attempt(i);
    assert.equal(last.status, 429);
  });
});
