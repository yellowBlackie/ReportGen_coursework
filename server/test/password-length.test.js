// Довжина нового пароля: bcrypt враховує лише перші 72 байти UTF-8, тому довший пароль під час реєстрації
// відхиляється (однаково на клієнті й сервері), а не обрізається непомітно. Мінімум — 8 символів, як і раніше.
// Вхід чинних користувачів, наявні хеші й алгоритм хешування не змінюються. Лише тестова БД.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import { createHarness } from './support/harness.js';
import {
  newPasswordProblem,
  utf8Length,
  PASSWORD_MAX_BYTES,
  PASSWORD_MIN_LENGTH,
} from '../../client/src/passwordRules.js';

// [опис, пароль, чи допустимий]
const CASES = [
  ['7 символів', 'Abcdef1', false],
  ['8 символів', 'Abcdef12', true],
  ['72 байти латиницею', 'a'.repeat(72), true],
  ['73 байти латиницею', 'a'.repeat(73), false],
  ['36 символів кирилицею = 72 байти', 'ж'.repeat(36), true],
  ['37 символів кирилицею = 74 байти', 'ж'.repeat(37), false],
  ['18 емодзі = 72 байти', '🔒'.repeat(18), true],
  ['19 емодзі = 76 байтів', '🔒'.repeat(19), false],
  ['70 байтів латиницею + «ж» = 72', 'a'.repeat(70) + 'ж', true],
  ['71 байт латиницею + «ж» = 73', 'a'.repeat(71) + 'ж', false],
];

test('межі правила: 8 символів і 72 байти UTF-8', () => {
  assert.equal(PASSWORD_MIN_LENGTH, 8);
  assert.equal(PASSWORD_MAX_BYTES, 72);
});

test('клієнтська перевірка рахує байти UTF-8 так само, як сервер (Buffer.byteLength)', () => {
  for (const [label, pw, ok] of CASES) {
    assert.equal(utf8Length(pw), Buffer.byteLength(pw, 'utf8'), label);
    assert.equal(newPasswordProblem(pw) === null, ok, label);
  }
  assert.match(newPasswordProblem('a'.repeat(73)), /72 байт/);
  assert.match(newPasswordProblem('short'), /8 символів/);
});

test('причина обмеження: bcrypt не розрізняє паролі, що відрізняються лише після 72-го байта', async () => {
  const hash = await bcrypt.hash('a'.repeat(72) + 'X', 4);
  assert.equal(await bcrypt.compare('a'.repeat(72) + 'Y', hash), true);
});

const h = await createHarness();
describe('Реєстрація: довгі паролі відхиляються, вхід чинних користувачів без змін', { skip: h.skip }, () => {
  before(async () => {
    await h.start();
    await h.resetDb();
  });
  after(() => h.stop());
  const register = (email, password) => h.api('POST', '/api/auth/register', { body: { email, password } });

  test('API приймає й відхиляє ті самі паролі, що й клієнт; відхилений пароль не створює користувача', async () => {
    for (const [i, [label, pw, ok]] of CASES.entries()) {
      const email = `len${i}@t.test`;
      const r = await register(email, pw);
      if (ok) assert.equal(r.status, 201, `${label}: ${r.text}`);
      else {
        h.assertSafeError(r, 400);
        if (utf8Length(pw) > PASSWORD_MAX_BYTES) assert.match(r.json.error, /72 байт/, label);
      }
      const { rows } = await h.query('SELECT count(*)::int n FROM users WHERE email=$1', [email]);
      assert.equal(rows[0].n, ok ? 1 : 0, label);
    }
  });

  test('прийнятий пароль у 72 байти працює для входу повністю, без обрізання', async () => {
    const pw = 'ж'.repeat(35) + 'ab'; // 72 байти
    assert.equal((await register('full72@t.test', pw)).status, 201);
    const login = password =>
      h.api('POST', '/api/auth/login', { body: { email: 'full72@t.test', password } });
    assert.equal((await login(pw)).status, 200);
    assert.equal((await login('ж'.repeat(35) + 'aX')).status, 401, 'інший останній символ — інший пароль');
  });

  test('чинний користувач із паролем понад 72 байти (створений раніше) входить як і раніше', async () => {
    const legacy = 'ж'.repeat(50); // 100 байтів — до цієї зміни реєстрація такий пароль приймала
    await h.query('INSERT INTO users(email,password_hash) VALUES($1,$2)', [
      'legacy-long@t.test',
      await bcrypt.hash(legacy, 4),
    ]);
    const r = await h.api('POST', '/api/auth/login', {
      body: { email: 'legacy-long@t.test', password: legacy },
    });
    assert.equal(r.status, 200, r.text);
  });
});
