// Підтвердження email при реєстрації (міграція 006). Листи приймає локальний SMTP-сервер, лише тестова БД.
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { createHarness, PASSWORD } from './support/harness.js';
import { startSmtp } from './support/smtp.js';

const FRONTEND = 'http://localhost:5173';
// TRUST_PROXY — щоб кожен запит мав свою IP-адресу й не впирався в загальний ліміт /api/auth.
const h = await createHarness({ TRUST_PROXY: '1', FRONTEND_URL: FRONTEND });
const { applySchema } = await import('../src/schema.js');
const { verificationSupported } = await import('../src/verification.js');
const NEW_PASSWORD = 'Another-pass-77';
const sha256 = s => createHash('sha256').update(s).digest('hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));

let ip = 0;
const post = (path, body, from = `10.0.${ip >> 8}.${++ip & 255}`) =>
  h.api('POST', path, { body, headers: { 'x-forwarded-for': from } });
const register = (email, password = PASSWORD) => post('/api/auth/register', { email, password });
const login = (email, password = PASSWORD) => post('/api/auth/login', { email, password });
const verify = (token, password = PASSWORD) => post('/api/auth/verify-email', { token, password });
const resend = (email, from) => post('/api/auth/resend-verification', { email }, from);
const sessionCookie = r => (r.headers.get('set-cookie') || '').match(/reportgen_session=[^;]+/)?.[0];
const tokenOf = mail => /#verify=([\w-]{43})/.exec(mail.body)?.[1];
const userRow = async email => (await h.query('SELECT * FROM users WHERE email=$1', [email])).rows[0];
const tokenRow = async email =>
  (
    await h.query('SELECT v.* FROM email_verifications v JOIN users u ON u.id=v.user_id WHERE u.email=$1', [
      email,
    ])
  ).rows[0];
// Знімає паузу між листами, ніби хвилина вже минула.
const skipCooldown = email =>
  h.query(
    "UPDATE email_verifications SET last_sent_at=now()-interval '61 seconds' WHERE user_id=(SELECT id FROM users WHERE email=$1)",
    [email],
  );

describe('Підтвердження email', { skip: h.skip }, () => {
  let smtp;
  const logs = [],
    tokens = [],
    original = { error: console.error, warn: console.warn, log: console.log };
  // Реєстрація з увімкненим прапорцем: повертає токен із надісланого листа.
  async function registered(email, password) {
    const before = smtp.mails.length;
    const r = await register(email, password);
    assert.equal(r.status, 201, r.text);
    const token = tokenOf(await smtp.waitFor(before + 1));
    tokens.push(token);
    return token;
  }

  before(async () => {
    smtp = await startSmtp();
    Object.assign(process.env, {
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String(smtp.port),
      SMTP_FROM: 'ReportGen <noreply@t.test>',
    });
    for (const level of Object.keys(original))
      console[level] = (...args) => logs.push(args.map(String).join(' '));
    await h.start();
  });
  after(async () => {
    Object.assign(console, original);
    await h.stop();
    await smtp.close();
  });
  beforeEach(async () => {
    process.env.EMAIL_VERIFICATION_REQUIRED = 'true';
    smtp.fail = false;
    smtp.mails.length = 0;
    await h.resetDb();
  });

  test('прапорець вимкнено: реєстрація як раніше — одразу сесія, без листа; нові маршрути недоступні', async () => {
    process.env.EMAIL_VERIFICATION_REQUIRED = 'false';
    const r = await register('off@t.test');
    assert.equal(r.status, 201, r.text);
    assert.equal(r.json.user.email, 'off@t.test');
    const me = await h.api('GET', '/api/me', { headers: { cookie: sessionCookie(r) } });
    assert.equal(me.status, 200);
    assert.equal((await userRow('off@t.test')).email_verified, true);
    assert.equal((await login('off@t.test')).status, 200);
    assert.equal((await verify(randomBytes(32).toString('base64url'))).status, 404);
    assert.equal((await resend('off@t.test')).status, 404);
    await sleep(200);
    assert.equal(smtp.mails.length, 0, 'лист не надсилається');
  });

  test('реєстрація: обліковий запис без сесії, у БД лише хеш токена, лист із посиланням', async () => {
    const r = await register('  New@T.test ');
    assert.equal(r.status, 201, r.text);
    assert.deepEqual(r.json, { verification: { email: 'new@t.test', sent: true } });
    assert.equal(sessionCookie(r), undefined, 'сесія не видається');
    const mail = await smtp.waitFor(1);
    assert.deepEqual(mail.to, ['new@t.test']);
    const token = tokenOf(mail);
    tokens.push(token);
    assert.ok(mail.body.includes(`${FRONTEND}/#verify=${token}`));
    assert.match(mail.body, /Підтвердити email/);
    assert.match(mail.body, /30 хвилин/);
    assert.match(mail.body, /не реєструвалися/);
    const user = await userRow('new@t.test');
    assert.equal(user.email_verified, false);
    assert.equal(user.email_verified_at, null);
    assert.equal(user.role, 'user');
    const row = await tokenRow('new@t.test');
    assert.equal(row.token_hash, sha256(token), 'зберігається SHA-256');
    assert.ok(!JSON.stringify(row).includes(token), 'сам токен у БД не зберігається');
    const ttl = new Date(row.expires_at) - Date.now();
    assert.ok(ttl > 29 * 60000 && ttl <= 30 * 60000, 'термін дії 30 хв');
  });

  test('вхід до підтвердження заборонено; неправильний пароль не розкриває статус', async () => {
    await registered('wait@t.test');
    const r = await login('wait@t.test');
    assert.equal(r.status, 403);
    assert.equal(r.json.code, 'email_not_verified');
    assert.equal(sessionCookie(r), undefined);
    const wrong = await login('wait@t.test', 'Wrong-password-1');
    assert.equal(wrong.status, 401);
    assert.equal(wrong.json.code, undefined);
  });

  test('успішне підтвердження: email позначено, токен видалено, вхід дозволено', async () => {
    const token = await registered('ok@t.test');
    const r = await verify(token);
    assert.equal(r.status, 200, r.text);
    assert.equal(sessionCookie(r), undefined, 'підтвердження саме по собі сесії не дає');
    const user = await userRow('ok@t.test');
    assert.equal(user.email_verified, true);
    assert.ok(user.email_verified_at);
    assert.equal(await tokenRow('ok@t.test'), undefined);
    const signIn = await login('ok@t.test');
    assert.equal(signIn.status, 200, signIn.text);
    const me = await h.api('GET', '/api/me', { headers: { cookie: sessionCookie(signIn) } });
    assert.equal(me.json.user.email, 'ok@t.test');
  });

  test('повторне використання токена відхиляється', async () => {
    const token = await registered('twice@t.test');
    assert.equal((await verify(token)).status, 200);
    const again = await verify(token);
    h.assertSafeError(again, 400);
    assert.equal(again.json.code, 'invalid');
  });

  test('неправильний або пошкоджений токен — 400, чужий обліковий запис не підтверджується', async () => {
    await registered('victim@t.test');
    for (const token of [randomBytes(32).toString('base64url'), 'abc', '', null, { $ne: 1 }, ['x']]) {
      const r = await verify(token);
      h.assertSafeError(r, 400);
      assert.equal(r.json.code, 'invalid');
    }
    assert.equal((await userRow('victim@t.test')).email_verified, false);
  });

  test('прострочений токен — 410, обліковий запис лишається непідтвердженим, новий лист працює', async () => {
    const token = await registered('late@t.test');
    await h.query("UPDATE email_verifications SET expires_at=now()-interval '1 second'");
    const r = await verify(token);
    h.assertSafeError(r, 410);
    assert.equal(r.json.code, 'expired');
    assert.equal((await userRow('late@t.test')).email_verified, false);
    await skipCooldown('late@t.test');
    assert.equal((await resend('late@t.test')).status, 200);
    const fresh = tokenOf(await smtp.waitFor(2));
    assert.equal((await verify(fresh)).status, 200);
  });

  test('одночасні спроби з одним токеном: успішна рівно одна', async () => {
    const token = await registered('race@t.test');
    const results = await Promise.all(Array.from({ length: 10 }, () => verify(token)));
    const statuses = results.map(r => r.status).sort();
    assert.deepEqual(statuses, [200, ...Array(9).fill(400)]);
    assert.equal((await userRow('race@t.test')).email_verified, true);
  });

  test('повторне надсилання: новий токен замінює старий; відповідь однакова для будь-якої адреси', async () => {
    const first = await registered('again@t.test');
    await skipCooldown('again@t.test');
    const known = await resend('again@t.test');
    const second = tokenOf(await smtp.waitFor(2));
    tokens.push(second);
    assert.notEqual(second, first);
    const unknown = await resend('nobody@t.test');
    await h.createUser('verified@t.test');
    const verified = await resend('verified@t.test');
    for (const r of [known, unknown, verified]) assert.equal(r.status, 200, r.text);
    assert.deepEqual(unknown.json, known.json);
    assert.deepEqual(verified.json, known.json);
    await sleep(300);
    assert.equal(smtp.mails.length, 2, 'для неіснуючої й підтвердженої адреси лист не надсилається');
    assert.equal((await verify(first)).status, 400, 'старий токен більше не діє');
    assert.equal((await verify(second)).status, 200);
  });

  test('частота: не частіше разу на хвилину й не більше 5 листів на добу', async () => {
    await registered('often@t.test');
    // Одразу після реєстрації — пауза; паралельні запити теж не обходять її.
    const quick = await Promise.all([1, 2, 3].map(() => resend('often@t.test')));
    for (const r of quick) assert.equal(r.status, 200);
    await sleep(300);
    assert.equal(smtp.mails.length, 1);
    assert.equal((await tokenRow('often@t.test')).send_count, 1);
    for (let n = 2; n <= 5; n++) {
      await skipCooldown('often@t.test');
      await resend('often@t.test');
      await smtp.waitFor(n);
    }
    await skipCooldown('often@t.test');
    await resend('often@t.test');
    await sleep(300);
    assert.equal(smtp.mails.length, 5, 'шостий лист за добу не надсилається');
    // Минула доба — ліміт відновлюється.
    await h.query("UPDATE email_verifications SET window_started_at=now()-interval '25 hours'");
    await resend('often@t.test');
    await smtp.waitFor(6);
    assert.equal((await tokenRow('often@t.test')).send_count, 1);
  });

  test('ліміт запитів на повторне надсилання з однієї IP-адреси — 429', async () => {
    const statuses = [];
    for (let i = 0; i < 11; i++) statuses.push((await resend(`spam${i}@t.test`, '10.9.9.9')).status);
    assert.deepEqual(statuses, [...Array(10).fill(200), 429]);
  });

  test('збій SMTP: обліковий запис створено, клієнт дізнається про збій, повтор доступний одразу', async () => {
    smtp.fail = true;
    const r = await register('down@t.test');
    assert.equal(r.status, 201, r.text);
    assert.deepEqual(r.json, { verification: { email: 'down@t.test', sent: false } });
    assert.equal((await tokenRow('down@t.test')).last_sent_at, null);
    assert.ok(logs.some(l => l.includes('Лист підтвердження не надіслано') && l.includes('550')));
    smtp.fail = false;
    assert.equal((await resend('down@t.test')).status, 200);
    const token = tokenOf(await smtp.waitFor(1));
    assert.equal((await verify(token)).status, 200);
  });

  test('без SMTP_HOST реєстрація теж не падає — sent:false', async () => {
    const host = process.env.SMTP_HOST;
    delete process.env.SMTP_HOST;
    try {
      const r = await register('nosmtp@t.test');
      assert.equal(r.status, 201, r.text);
      assert.equal(r.json.verification.sent, false);
    } finally {
      process.env.SMTP_HOST = host;
    }
  });

  test('зайнята адреса: підтверджена — 409; непідтверджену можна зареєструвати знову з новим паролем', async () => {
    await h.createUser('taken@t.test');
    h.assertSafeError(await register('taken@t.test'), 409);
    const first = await registered('squat@t.test', 'Squatter-pass-1');
    const before = await userRow('squat@t.test');
    // Поки діє пауза між листами, пароль не змінюється.
    const early = await register('squat@t.test', NEW_PASSWORD);
    h.assertSafeError(early, 429);
    assert.equal((await userRow('squat@t.test')).password_hash, before.password_hash);
    await skipCooldown('squat@t.test');
    const second = await registered('squat@t.test', NEW_PASSWORD);
    const after = await userRow('squat@t.test');
    assert.equal(after.id, before.id);
    assert.ok(await bcrypt.compare(NEW_PASSWORD, after.password_hash));
    assert.equal((await verify(first, NEW_PASSWORD)).status, 400, 'посилання з першої реєстрації не діє');
    assert.equal((await verify(second, NEW_PASSWORD)).status, 200);
    assert.equal((await login('squat@t.test', 'Squatter-pass-1')).status, 401);
    assert.equal((await login('squat@t.test', NEW_PASSWORD)).status, 200);
    h.assertSafeError(await register('squat@t.test'), 409);
  });

  test('неправильний пароль під час підтвердження — 401, токен лишається чинним', async () => {
    const token = await registered('pw@t.test');
    for (const password of ['Wrong-password-1', '', null]) {
      const r = await verify(token, password);
      h.assertSafeError(r, 401);
      assert.equal(r.json.code, 'wrong_password');
    }
    assert.equal((await userRow('pw@t.test')).email_verified, false);
    assert.equal((await verify(token)).status, 200, 'з правильним паролем той самий токен працює');
  });

  test('захоплення: чужа реєстрація першою — власник пошти не підтверджує запис із чужим паролем', async () => {
    const attackerToken = await registered('owner@t.test', 'Attacker-pass-1');
    // Власник пошти відкриває лист і вводить свій пароль — підтвердження не відбувається.
    h.assertSafeError(await verify(attackerToken, PASSWORD), 401);
    assert.equal((await userRow('owner@t.test')).email_verified, false);
    assert.equal((await login('owner@t.test', 'Attacker-pass-1')).status, 403, 'нападник не входить');
    // Власник реєструється сам — посилання нападника більше не діє.
    await skipCooldown('owner@t.test');
    const ownerToken = await registered('owner@t.test', PASSWORD);
    assert.equal((await verify(attackerToken, 'Attacker-pass-1')).status, 400);
    assert.equal((await verify(ownerToken, PASSWORD)).status, 200);
    assert.equal((await login('owner@t.test', 'Attacker-pass-1')).status, 401);
    assert.equal((await login('owner@t.test', PASSWORD)).status, 200);
  });

  test('захоплення: повторна реєстрація чужим паролем — власник пошти не підтверджує її своїм', async () => {
    const ownerToken = await registered('target@t.test', PASSWORD);
    await skipCooldown('target@t.test');
    const attackerToken = await registered('target@t.test', 'Attacker-pass-1');
    assert.equal((await verify(ownerToken, PASSWORD)).status, 400, 'старе посилання власника не діє');
    // Новий лист приходить власнику, але з його паролем підтвердити не вийде.
    h.assertSafeError(await verify(attackerToken, PASSWORD), 401);
    const user = await userRow('target@t.test');
    assert.equal(user.email_verified, false);
    assert.equal((await login('target@t.test', 'Attacker-pass-1')).status, 403);
    // Власник відновлює контроль повторною реєстрацією.
    await skipCooldown('target@t.test');
    const fresh = await registered('target@t.test', PASSWORD);
    assert.equal((await verify(fresh, PASSWORD)).status, 200);
    assert.equal((await login('target@t.test', 'Attacker-pass-1')).status, 401);
  });

  test('стара сесія непідтвердженого користувача не діє з увімкненим прапорцем', async () => {
    const user = await h.createUser('stale@t.test');
    await h.query('UPDATE users SET email_verified=false WHERE id=$1', [user.id]);
    for (const path of ['/api/me', '/api/templates', '/api/subscriptions'])
      h.assertSafeError(await h.api('GET', path, { user }), 401);
    process.env.EMAIL_VERIFICATION_REQUIRED = 'false';
    assert.equal((await h.api('GET', '/api/me', { user })).status, 200, 'з вимкненим прапорцем — як раніше');
    process.env.EMAIL_VERIFICATION_REQUIRED = 'true';
    const verified = await h.createUser('fresh@t.test');
    assert.equal((await h.api('GET', '/api/templates', { user: verified })).status, 200);
  });

  test('старі облікові записи й ролі: вхід, чинні сесії й адмінпанель працюють з увімкненим прапорцем', async () => {
    const admin = await h.createUser('old-admin@t.test', { role: 'admin' }),
      user = await h.createUser('old-user@t.test');
    for (const u of [admin, user]) assert.equal((await h.api('GET', '/api/me', { user: u })).status, 200);
    assert.equal((await login('old-user@t.test')).status, 200);
    assert.equal(
      (await h.api('GET', '/api/users', { user })).status,
      403,
      'користувач не бачить адмінпанель',
    );
    const list = await h.api('GET', '/api/users', { user: admin });
    assert.equal(list.status, 200);
    assert.equal(list.json.users.length, 2);
    await h.createUser('old-blocked@t.test', { blocked: true });
    assert.equal((await login('old-blocked@t.test')).status, 403, 'блокування діє як раніше');
  });

  test('новий код до міграції 006 (прапорець вимкнено) працює як раніше; після міграції старі записи підтверджені', async () => {
    process.env.EMAIL_VERIFICATION_REQUIRED = 'false';
    await h.query('DROP TABLE email_verifications');
    await h.query('ALTER TABLE users DROP COLUMN email_verified, DROP COLUMN email_verified_at');
    try {
      assert.equal(await verificationSupported(), false, 'сервер із прапорцем true відмовився б стартувати');
      const admin = await h.createUser('pre-admin@t.test', { role: 'admin' });
      const r = await register('pre-new@t.test');
      assert.equal(r.status, 201, r.text);
      const cookie = sessionCookie(r);
      assert.equal((await h.api('GET', '/api/me', { headers: { cookie } })).status, 200);
      assert.equal((await login('pre-new@t.test')).status, 200);
      assert.equal((await h.api('GET', '/api/users', { user: admin })).status, 200);
      assert.equal((await verify(randomBytes(32).toString('base64url'))).status, 404);
      assert.equal((await resend('pre-new@t.test')).status, 404);
      const del = await h.api('DELETE', '/api/me', { headers: { cookie }, body: { password: PASSWORD } });
      assert.equal(del.status, 200, del.text);
      await register('pre-kept@t.test');
    } finally {
      await applySchema(h.pool);
    }
    const { rows } = await h.query('SELECT email,email_verified,email_verified_at FROM users ORDER BY email');
    assert.deepEqual(
      rows.map(u => [u.email, u.email_verified, u.email_verified_at]),
      [
        ['pre-admin@t.test', true, null],
        ['pre-kept@t.test', true, null],
      ],
    );
    process.env.EMAIL_VERIFICATION_REQUIRED = 'true';
    assert.equal((await login('pre-kept@t.test')).status, 200, 'після міграції й увімкнення доступ зберігся');
  });

  test('міграцію можна виконати повторно: паролі, ролі, сесії й статуси не змінюються', async () => {
    const admin = await h.createUser('m-admin@t.test', { role: 'admin' });
    await registered('m-new@t.test');
    const snapshot = async () =>
      (
        await h.query(
          'SELECT id,email,password_hash,role,is_blocked,token_version,email_verified FROM users ORDER BY email',
        )
      ).rows;
    const before = await snapshot(),
      tokenBefore = await tokenRow('m-new@t.test');
    await applySchema(h.pool);
    await applySchema(h.pool);
    assert.deepEqual(await snapshot(), before);
    assert.deepEqual(await tokenRow('m-new@t.test'), tokenBefore);
    assert.equal((await h.api('GET', '/api/me', { user: admin })).status, 200, 'сесія лишається чинною');
  });

  test('прапорець вимкнули: непідтверджений користувач входить як раніше', async () => {
    await registered('later@t.test');
    process.env.EMAIL_VERIFICATION_REQUIRED = 'false';
    assert.equal((await login('later@t.test')).status, 200);
  });

  test('видалення облікового запису видаляє й токен підтвердження', async () => {
    await registered('gone@t.test');
    await h.query('DELETE FROM users WHERE email=$1', ['gone@t.test']);
    assert.equal((await h.query('SELECT count(*)::int AS n FROM email_verifications')).rows[0].n, 0);
  });

  test('токени й паролі не потрапляють у журнали', () => {
    assert.ok(tokens.length > 5);
    const all = logs.join('\n');
    for (const t of tokens) assert.ok(!all.includes(t), 'токен у журналі');
    assert.ok(!all.includes(PASSWORD) && !all.includes(NEW_PASSWORD), 'пароль у журналі');
    assert.doesNotMatch(all, /#verify=/);
  });
});
