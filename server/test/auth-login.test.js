// Вхід у систему: однакова зовнішня відповідь для неіснуючого email і неправильного пароля, однаковий обсяг
// роботи BCrypt (захист від визначення зареєстрованих адрес за часом відповіді), блокування, сесії, ліміт спроб.
// Лише тестова БД. Доказ виправлення — кількість перевірок BCrypt, а не пороги часу.
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import { createHarness, PASSWORD } from './support/harness.js';

const h = await createHarness();

// Лічильник викликів bcrypt.compare: app.js використовує той самий екземпляр модуля bcryptjs.
const compareCalls = [];
const originalCompare = bcrypt.compare;
const login = (email, password) => h.api('POST', '/api/auth/login', { body: { email, password } });
const sessionCookie = r => (r.headers.get('set-cookie') || '').match(/reportgen_session=[^;]+/)?.[0];

describe('Вхід у систему', { skip: h.skip }, () => {
  let user;
  before(async () => {
    bcrypt.compare = (...args) => {
      compareCalls.push(args[1]);
      return originalCompare.apply(bcrypt, args);
    };
    await h.start();
  });
  after(async () => {
    bcrypt.compare = originalCompare;
    await h.stop();
  });
  beforeEach(async () => {
    await h.resetDb();
    user = await h.createUser('login-user@t.test');
    compareCalls.length = 0;
  });

  test('правильний пароль — 200, cookie сесії, /api/me працює', async () => {
    const r = await login('login-user@t.test', PASSWORD);
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.user.email, 'login-user@t.test');
    const cookie = sessionCookie(r);
    assert.ok(cookie, 'видано cookie сесії');
    assert.match(r.headers.get('set-cookie'), /HttpOnly/i);
    assert.match(r.headers.get('set-cookie'), /SameSite=Strict/i);
    const me = await h.api('GET', '/api/me', { headers: { cookie } });
    assert.equal(me.status, 200);
    assert.equal(me.json.user.id, user.id);
  });

  test('email без урахування регістру й пробілів', async () => {
    const r = await login('  LOGIN-User@T.test ', PASSWORD);
    assert.equal(r.status, 200, r.text);
  });

  test('неіснуючий email і неправильний пароль — однакова відповідь і однакова перевірка BCrypt', async () => {
    const wrong = await login('login-user@t.test', 'Wrong-password-1!');
    const callsForWrong = compareCalls.length;
    const missing = await login('nobody@t.test', 'Wrong-password-1!');
    const callsForMissing = compareCalls.length - callsForWrong;
    for (const r of [wrong, missing]) {
      h.assertSafeError(r, 401);
      assert.equal(sessionCookie(r), undefined, 'cookie не видається');
    }
    assert.deepEqual(missing.json, wrong.json, 'однакове тіло відповіді');
    assert.equal(missing.headers.get('content-type'), wrong.headers.get('content-type'));
    assert.equal(callsForWrong, 1);
    assert.equal(callsForMissing, 1, 'для неіснуючого email теж виконується перевірка BCrypt');
  });

  test('фіктивний хеш має ту саму складність BCrypt (12), що й паролі користувачів', async () => {
    await login('nobody@t.test', 'x');
    const hashes = [];
    const spy = bcrypt.compare;
    bcrypt.compare = (pw, hash) => {
      hashes.push(hash);
      return spy(pw, hash);
    };
    try {
      await login('nobody2@t.test', 'x');
    } finally {
      bcrypt.compare = spy;
    }
    assert.equal(hashes.length, 1);
    assert.equal(bcrypt.getRounds(hashes[0]), 12);
  });

  test('порожні або нерядкові облікові дані — 401 без розкриття деталей', async () => {
    h.assertSafeError(await login('', ''), 401);
    h.assertSafeError(await h.api('POST', '/api/auth/login', { body: {} }), 401);
  });

  test('заблокований: правильний пароль — 403; неправильний — 401, як для неіснуючого email', async () => {
    await h.createUser('blocked@t.test', { blocked: true });
    const ok = await login('blocked@t.test', PASSWORD);
    h.assertSafeError(ok, 403);
    assert.equal(sessionCookie(ok), undefined, 'заблокованому сесія не видається');
    const wrong = await login('blocked@t.test', 'Wrong-password-1!');
    const missing = await login('nobody@t.test', 'Wrong-password-1!');
    assert.equal(wrong.status, 401);
    assert.deepEqual(wrong.json, missing.json);
  });

  test('наявний користувач зі старим 8-символьним паролем входить як і раніше', async () => {
    const legacy = 'abcd1234'; // відповідав попереднім вимогам (від 8 символів), без спецсимволу
    await h.query('INSERT INTO users(email,password_hash) VALUES($1,$2)', [
      'legacy@t.test',
      await bcrypt.hash(legacy, 4),
    ]);
    const r = await login('legacy@t.test', legacy);
    assert.equal(r.status, 200, r.text);
  });

  test('сесії: вихід інвалідує cookie, повторний вхід видає нову робочу сесію', async () => {
    const first = sessionCookie(await login('login-user@t.test', PASSWORD));
    const out = await h.api('POST', '/api/auth/logout', { headers: { cookie: first } });
    assert.equal(out.status, 200);
    h.assertSafeError(await h.api('GET', '/api/me', { headers: { cookie: first } }), 401);
    const second = sessionCookie(await login('login-user@t.test', PASSWORD));
    assert.equal((await h.api('GET', '/api/me', { headers: { cookie: second } })).status, 200);
  });

  // Останнім: ліміт /api/auth спільний для всіх запитів цього процесу з одного IP.
  test('ліміт спроб входу: після 50 запитів за 15 хв — 429 і для неіснуючих, і для наявних адрес', async () => {
    let last;
    for (let i = 0; i < 60 && last?.status !== 429; i++) last = await login('nobody@t.test', 'x');
    h.assertSafeError(last, 429);
    h.assertSafeError(await login('login-user@t.test', PASSWORD), 429);
  });
});
