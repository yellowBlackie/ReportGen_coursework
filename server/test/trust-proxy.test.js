// Розгортання за проксі (Vercel → Render): з TRUST_PROXY=2 ліміт спроб входу рахується окремо для кожного
// відвідувача (IP з X-Forwarded-For), а не один на всіх. Без змінної (локально) заголовок не довіряється.
// Лише тестова БД; користувачів із такими адресами немає — усі спроби входу невдалі.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from './support/harness.js';

const h = await createHarness({ TRUST_PROXY: '2' });

describe('trust proxy для розгортання за проксі', { skip: h.skip }, () => {
  before(() => h.start());
  after(() => h.stop());
  // Як за Vercel → Render: X-Forwarded-For = «відвідувач, вихідна адреса Vercel»; з'єднання — від проксі Render.
  const login = visitor =>
    h.api('POST', '/api/auth/login', {
      body: { email: 'nobody@t.test', password: 'Wrong-password-1' },
      headers: { 'x-forwarded-for': `${visitor}, 76.76.21.21` },
    });

  test('ліміт спроб входу окремий для кожного відвідувача', async () => {
    assert.equal(h.app.get('trust proxy'), 2);
    let last;
    for (let i = 0; i < 51; i++) last = await login('198.51.100.7');
    assert.equal(last.status, 429, 'відвідувач A вичерпав ліміт');
    const other = await login('203.0.113.9');
    assert.equal(other.status, 401, 'відвідувач B не постраждав від ліміту відвідувача A');
  });
});
