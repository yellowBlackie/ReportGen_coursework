// Інтеграційні тести REST API. Працюють ТІЛЬКИ з окремою тестовою БД (<робоча>_test),
// див. test/support/testDb.js. Робоча база не відкривається і не змінюється.
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { prepareTestDatabase } from './support/testDb.js';

process.env.JWT_SECRET = 'reportgen-integration-tests-only-secret-0123456789';
const setup = await prepareTestDatabase();
const skip = setup.ok ? false : `Інтеграційні тести пропущено: ${setup.reason}`;

let app, pool, query, reportContext, server, base, hash;
if (setup.ok) {
  // Імпорт після перемикання DATABASE_URL на тестову БД.
  ({ default: app } = await import('../src/app.js'));
  ({ pool, query } = await import('../src/db.js'));
  ({ reportContext } = await import('../src/service.js'));
}

const PASSWORD = 'Correct-horse-42';
const RANDOM_UUID = '00000000-0000-4000-8000-000000000000';
const INTERNAL_DETAILS = /SyntaxError|uuid|position|stack|node_modules|TypeError|Cannot read|syntax/i;

async function resetDb() {
  await query('TRUNCATE mail_logs,subscriptions,reports,templates,sales,users RESTART IDENTITY CASCADE');
}
async function createUser(email, { role = 'user', blocked = false } = {}) {
  const { rows } = await query(
    'INSERT INTO users(email,password_hash,role,is_blocked) VALUES($1,$2,$3,$4) RETURNING id,email,role,is_blocked,token_version',
    [email, hash, role, blocked],
  );
  return rows[0];
}
const cookieFor = u =>
  'reportgen_session=' +
  jwt.sign({ sub: u.id, version: u.token_version }, process.env.JWT_SECRET, {
    expiresIn: '5m',
    issuer: 'reportgen',
  });
async function api(method, path, { user, body, raw, headers = {} } = {}) {
  const h = { ...headers };
  if (user) h.cookie = cookieFor(user);
  let payload;
  if (raw !== undefined) {
    payload = raw;
    h['content-type'] ??= 'application/json';
  } else if (body instanceof FormData) payload = body;
  else if (body !== undefined) {
    payload = JSON.stringify(body);
    h['content-type'] = 'application/json';
  }
  const res = await fetch(base + path, { method, headers: h, body: payload });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, json, text };
}
function assertSafeError(r, status) {
  assert.equal(r.status, status, r.text);
  assert.equal(typeof r.json?.error, 'string', r.text);
  assert.doesNotMatch(r.text, INTERNAL_DETAILS);
}
const activeAdmins = async () =>
  (await query("SELECT count(*)::int n FROM users WHERE role='admin' AND NOT is_blocked")).rows[0].n;
const salesTemplateBlocks = [
  { type: 'heading', content: 'Звіт' },
  {
    type: 'table',
    columns: [
      { key: 'document_no', label: 'Документ' },
      { key: 'amount', label: 'Сума' },
    ],
  },
  { type: 'variable', content: 'grand_total', label: 'Загалом' },
];
async function createTemplate(user, blocks = salesTemplateBlocks) {
  const r = await api('POST', '/api/templates', { user, body: { name: 'Тест', blocks } });
  assert.equal(r.status, 201, r.text);
  return r.json.template;
}

describe('Інтеграційні тести API', { skip }, () => {
  before(async () => {
    const db = (await query('SELECT current_database() AS d')).rows[0].d;
    assert.match(db, /_test$/, 'тести дозволено запускати лише на тестовій БД');
    hash = await bcrypt.hash(PASSWORD, 4);
    server = app.listen(0);
    base = 'http://127.0.0.1:' + server.address().port;
  });
  after(async () => {
    server?.close();
    await pool?.end();
  });

  describe('Обробка помилок', () => {
    let admin, user, template;
    beforeEach(async () => {
      await resetDb();
      admin = await createUser('admin@t.test', { role: 'admin' });
      user = await createUser('user@t.test');
      template = await createTemplate(admin);
    });

    test('некоректний UUID шаблону повертає 400 у всіх маршрутах', async () => {
      for (const [method, path] of [
        ['GET', '/api/templates/not-a-uuid'],
        ['PUT', '/api/templates/not-a-uuid'],
        ['DELETE', '/api/templates/not-a-uuid'],
        ['POST', '/api/templates/not-a-uuid/preview'],
        ['POST', '/api/templates/not-a-uuid/pdf'],
        ['GET', '/api/templates/1%27%20OR%201=1'],
      ])
        assertSafeError(
          await api(method, path, { user: admin, body: method === 'GET' ? undefined : {} }),
          400,
        );
    });
    test('коректний, але відсутній UUID повертає 404', async () => {
      assertSafeError(await api('GET', '/api/templates/' + RANDOM_UUID, { user: admin }), 404);
      assertSafeError(
        await api('PUT', '/api/templates/' + RANDOM_UUID, { user: admin, body: { name: 'x' } }),
        404,
      );
      assertSafeError(await api('DELETE', '/api/templates/' + RANDOM_UUID, { user: admin }), 404);
      assertSafeError(
        await api('POST', '/api/templates/' + RANDOM_UUID + '/preview', { user: admin, body: {} }),
        404,
      );
    });
    test('існуючий шаблон за коректним UUID повертає 200', async () => {
      const r = await api('GET', '/api/templates/' + template.id, { user: admin });
      assert.equal(r.status, 200);
      assert.equal(r.json.template.id, template.id);
    });
    test('некоректний UUID користувача і підписки повертає 400, відсутній — 404', async () => {
      assertSafeError(await api('PATCH', '/api/users/abc', { user: admin, body: { is_blocked: true } }), 400);
      assertSafeError(
        await api('PATCH', '/api/users/' + RANDOM_UUID, { user: admin, body: { is_blocked: true } }),
        404,
      );
      assertSafeError(await api('PATCH', '/api/subscriptions/abc', { user, body: { active: false } }), 400);
      assertSafeError(
        await api('PATCH', '/api/subscriptions/' + RANDOM_UUID, { user, body: { active: false } }),
        404,
      );
    });
    test('некоректний template_id у підписці повертає 400', async () => {
      assertSafeError(await api('POST', '/api/subscriptions', { user, body: { template_id: 'abc' } }), 400);
      assertSafeError(
        await api('POST', '/api/subscriptions', { user, body: { template_id: { id: 1 } } }),
        400,
      );
      assertSafeError(await api('POST', '/api/subscriptions', { user, body: {} }), 400);
    });
    test('некоректний JSON повертає 400 без внутрішніх деталей', async () => {
      assertSafeError(
        await api('POST', '/api/templates/' + template.id + '/preview', { user: admin, raw: '{bad json' }),
        400,
      );
      assertSafeError(await api('POST', '/api/auth/login', { raw: '{"email":' }), 400);
      assertSafeError(await api('POST', '/api/templates', { user: admin, raw: 'null' }), 400);
    });
    test('завеликий JSON повертає 413', async () => {
      // P2-E.1: для збереження шаблонів ліміт тіла 1 МБ (40 блоків по 4000 символів кирилицею мають зберігатися).
      assertSafeError(
        await api('POST', '/api/templates', {
          user: admin,
          raw: JSON.stringify({ name: 'x', description: 'y'.repeat(1100 * 1024) }),
        }),
        413,
      );
      // У межах ліміту завеликий опис відхиляє вже валідація (400), а не розбір тіла.
      assertSafeError(
        await api('POST', '/api/templates', {
          user: admin,
          raw: JSON.stringify({ name: 'x', description: 'y'.repeat(400 * 1024) }),
        }),
        400,
      );
    });
    test('невідомий маршрут API повертає 404 у форматі JSON', async () => {
      assertSafeError(await api('GET', '/api/does-not-exist', { user }), 404);
    });
    test('некоректні колонки таблиці повертають 400 при створенні та редагуванні', async () => {
      const bad = [
        [null],
        [42],
        [{ key: null, label: 'A' }],
        [{ key: {}, label: 'A' }],
        [{ key: 'amount', label: {} }],
        [],
      ];
      for (const columns of bad) {
        assertSafeError(
          await api('POST', '/api/templates', {
            user: admin,
            body: { name: 'x', blocks: [{ type: 'table', columns }] },
          }),
          400,
        );
        assertSafeError(
          await api('PUT', '/api/templates/' + template.id, {
            user: admin,
            body: { blocks: [{ type: 'table', columns }] },
          }),
          400,
        );
      }
      assertSafeError(
        await api('POST', '/api/templates', { user: admin, body: { name: 'x', blocks: [null] } }),
        400,
      );
      assertSafeError(
        await api('POST', '/api/templates', { user: admin, body: { name: 'x', blocks: 'abc' } }),
        400,
      );
      assertSafeError(
        await api('POST', '/api/templates', {
          user: admin,
          body: { name: 'x', blocks: [{ type: 'variable', content: 'a}}' }] },
        }),
        400,
      );
    });
    test('некоректні параметри звіту повертають 400', async () => {
      assertSafeError(
        await api('POST', '/api/templates/' + template.id + '/preview', {
          user: admin,
          body: { parameters: { date_from: '2026-02-30' } },
        }),
        400,
      );
      assertSafeError(
        await api('POST', '/api/templates/' + template.id + '/preview', {
          user: admin,
          body: { parameters: { department: { $ne: '' } } },
        }),
        400,
      );
      assertSafeError(
        await api('POST', '/api/templates/' + template.id + '/pdf', {
          user: admin,
          body: { parameters: { date_from: '2026-11-10', date_to: '2026-11-01' } },
        }),
        400,
      );
    });
    test('пошкоджений DOCX повертає 400', async () => {
      const form = new FormData();
      form.append('name', 'Битий файл');
      form.append('file', new Blob([Buffer.from('це не zip-архів')]), 'broken.docx');
      assertSafeError(await api('POST', '/api/templates/upload', { user: admin, body: form }), 400);
    });
    test('пошкоджений multipart повертає 400', async () => {
      const r = await api('POST', '/api/templates/upload', {
        user: admin,
        raw: '--x\r\nContent-Disposition: form-data; name="file"; filename="a.html"\r\n\r\nabc',
        headers: { 'content-type': 'multipart/form-data; boundary=x' },
      });
      assertSafeError(r, 400);
    });
    test('PATCH користувача без полів повертає 400', async () => {
      assertSafeError(await api('PATCH', '/api/users/' + user.id, { user: admin, body: {} }), 400);
    });
    test('нестрокові поля входу не спричиняють 500', async () => {
      const r = await api('POST', '/api/auth/login', { body: { email: { a: 1 }, password: ['x'] } });
      assert.ok([400, 401].includes(r.status), r.text);
    });
  });

  describe('Захист адміністратора', () => {
    beforeEach(resetDb);

    test('єдиний активний адміністратор не може видалити свій акаунт', async () => {
      const admin = await createUser('admin@t.test', { role: 'admin' });
      assertSafeError(await api('DELETE', '/api/me', { user: admin, body: { password: PASSWORD } }), 409);
      assert.equal(await activeAdmins(), 1);
    });
    test('адміністратор не може видалити себе, якщо інший адміністратор заблокований', async () => {
      const admin = await createUser('admin@t.test', { role: 'admin' });
      await createUser('blocked-admin@t.test', { role: 'admin', blocked: true });
      assertSafeError(await api('DELETE', '/api/me', { user: admin, body: { password: PASSWORD } }), 409);
      assert.equal(await activeAdmins(), 1);
    });
    test('адміністратор може видалити себе, якщо є інший активний адміністратор', async () => {
      const admin = await createUser('admin@t.test', { role: 'admin' });
      await createUser('admin2@t.test', { role: 'admin' });
      assert.equal(
        (await api('DELETE', '/api/me', { user: admin, body: { password: PASSWORD } })).status,
        200,
      );
      assert.equal(await activeAdmins(), 1);
    });
    test('звичайний користувач може видалити свій акаунт навіть без адміністраторів у системі', async () => {
      const user = await createUser('user@t.test');
      assert.equal((await api('DELETE', '/api/me', { user, body: { password: PASSWORD } })).status, 200);
    });
    test('невірний пароль при видаленні повертає 403', async () => {
      const user = await createUser('user@t.test');
      assertSafeError(await api('DELETE', '/api/me', { user, body: { password: 'wrong-password' } }), 403);
    });
    test('адміністратор не може зняти з себе роль або заблокувати себе', async () => {
      const admin = await createUser('admin@t.test', { role: 'admin' });
      assertSafeError(
        await api('PATCH', '/api/users/' + admin.id, { user: admin, body: { role: 'user' } }),
        400,
      );
      assertSafeError(
        await api('PATCH', '/api/users/' + admin.id, { user: admin, body: { is_blocked: true } }),
        400,
      );
      assert.equal(await activeAdmins(), 1);
    });
    test('UUID у верхньому регістрі не дозволяє обійти заборону зміни власної ролі', async () => {
      const admin = await createUser('admin@t.test', { role: 'admin' });
      await createUser('admin2@t.test', { role: 'admin' });
      assertSafeError(
        await api('PATCH', '/api/users/' + admin.id.toUpperCase(), { user: admin, body: { role: 'user' } }),
        400,
      );
      assertSafeError(
        await api('PATCH', '/api/users/' + admin.id.toUpperCase(), {
          user: admin,
          body: { is_blocked: true },
        }),
        400,
      );
      assert.equal(await activeAdmins(), 2);
    });
    test('паралельне взаємне пониження/блокування адміністраторів не залишає систему без активного адміністратора', async () => {
      for (let i = 0; i < 10; i++) {
        await resetDb();
        const a = await createUser(`a${i}@t.test`, { role: 'admin' }),
          b = await createUser(`b${i}@t.test`, { role: 'admin' });
        const patch = i % 2 ? { is_blocked: true } : { role: 'user' };
        const [r1, r2] = await Promise.all([
          api('PATCH', '/api/users/' + b.id, { user: a, body: patch }),
          api('PATCH', '/api/users/' + a.id, { user: b, body: patch }),
        ]);
        const n = await activeAdmins();
        assert.ok(n >= 1, `ітерація ${i}: статуси ${r1.status}/${r2.status}, активних адміністраторів ${n}`);
        assert.ok([r1.status, r2.status].includes(200), `ітерація ${i}: ${r1.text} | ${r2.text}`);
        for (const r of [r1, r2]) assert.ok([200, 401, 403, 409].includes(r.status), r.text);
      }
    });
    test('рольова модель збережена: призначення, блокування й розблокування користувача', async () => {
      const admin = await createUser('admin@t.test', { role: 'admin' });
      const user = await createUser('user@t.test');
      let r = await api('PATCH', '/api/users/' + user.id, { user: admin, body: { role: 'admin' } });
      assert.equal(r.status, 200);
      assert.equal(r.json.user.role, 'admin');
      r = await api('PATCH', '/api/users/' + user.id, { user: admin, body: { is_blocked: true } });
      assert.equal(r.status, 200);
      assert.equal(r.json.user.is_blocked, true);
      assert.equal(
        (await api('GET', '/api/me', { user })).status,
        401,
        'старий токен заблокованого користувача недійсний',
      );
      r = await api('PATCH', '/api/users/' + user.id, {
        user: admin,
        body: { is_blocked: false, role: 'user' },
      });
      assert.equal(r.status, 200);
      assert.equal(r.json.user.is_blocked, false);
      assert.equal(r.json.user.role, 'user');
      r = await api('PATCH', '/api/users/' + admin.id, { user: admin, body: { role: 'admin' } });
      assert.equal(r.status, 200, 'адміністратор може повторно підтвердити власну роль');
    });
    test('адміністратор може понизити іншого адміністратора, якщо сам лишається активним', async () => {
      const a = await createUser('a@t.test', { role: 'admin' }),
        b = await createUser('b@t.test', { role: 'admin' });
      assert.equal(
        (await api('PATCH', '/api/users/' + b.id, { user: a, body: { role: 'user' } })).status,
        200,
      );
      assert.equal(await activeAdmins(), 1);
    });
    test('звичайний користувач не має доступу до керування користувачами', async () => {
      const user = await createUser('user@t.test');
      const admin = await createUser('admin@t.test', { role: 'admin' });
      assertSafeError(await api('GET', '/api/users', { user }), 403);
      assertSafeError(await api('PATCH', '/api/users/' + admin.id, { user, body: { role: 'user' } }), 403);
      assertSafeError(await api('GET', '/api/admin/mail-logs', { user }), 403);
    });
  });

  describe('Підрахунок звітів', () => {
    let admin;
    beforeEach(async () => {
      await resetDb();
      admin = await createUser('admin@t.test', { role: 'admin' });
    });
    async function insertBulk(n) {
      await query(
        `INSERT INTO sales(document_no,customer,department,amount,sold_at)
    SELECT 'BULK-'||lpad(i::text,4,'0'),'Клієнт '||i,'Опт',round(i*1.11,2),date '2026-10-01'+(i%30) FROM generate_series(1,$1::int) i`,
        [n],
      );
    }
    async function insertFixtures() {
      const rows = [
        ['F-1', 'ТОВ Весна', 'Продажі B2B', '100.10', '2026-10-01'],
        ['F-2', 'ПП Логістик', 'Продажі B2B', '200.20', '2026-10-15'],
        ['F-3', 'ФОП Сонце', 'Роздріб', '300.30', '2026-10-31'],
        ['F-4', '100% Знижка', 'Роздріб', '400.40', '2026-11-01'],
        ['F-5', 'Клієнт_А', 'Роздріб', '0.10', '2026-11-02'],
        ['F-6', 'КлієнтБА', 'Роздріб', '0.20', '2026-11-02'],
      ];
      for (const r of rows)
        await query(
          'INSERT INTO sales(document_no,customer,department,amount,sold_at) VALUES($1,$2,$3,$4,$5)',
          r,
        );
    }
    const docs = ctx => ctx.rows.map(r => r.document_no).sort();

    test('вибірка понад 500 записів: сума і кількість рахуються за всіма записами', async () => {
      await insertBulk(520);
      const ctx = await reportContext(admin, {});
      const expected = (await query('SELECT sum(amount)::text s FROM sales')).rows[0].s;
      assert.equal(expected, '150360.60');
      assert.equal(ctx.grand_total, '150360.60');
      assert.equal(ctx.rows.length, 500);
      assert.equal(ctx.row_count, 500);
      assert.equal(ctx.total_count, 520);
      assert.equal(ctx.row_limit, 500);
      assert.equal(ctx.rows_truncated, true);
    });
    test('рівно 500 записів не вважаються неповною вибіркою', async () => {
      await insertBulk(500);
      const ctx = await reportContext(admin, {});
      assert.equal(ctx.rows.length, 500);
      assert.equal(ctx.total_count, 500);
      assert.equal(ctx.rows_truncated, false);
    });
    test('попередній перегляд явно повідомляє про неповну вибірку', async () => {
      await insertBulk(520);
      const t = await createTemplate(admin);
      const r = await api('POST', '/api/templates/' + t.id + '/preview', {
        user: admin,
        body: { parameters: {} },
      });
      assert.equal(r.status, 200, r.text);
      assert.deepEqual(r.json.meta, { shown_count: 500, total_count: 520, row_limit: 500, truncated: true });
      assert.match(r.json.html, /class="report-notice"/);
      assert.match(r.json.html, /перші 500 з 520/);
      assert.match(r.json.html, /150360\.60/);
      assert.equal((r.json.html.match(/BULK-/g) || []).length, 500);
    });
    test('повна вибірка: без попередження, формат відповіді сумісний', async () => {
      await insertFixtures();
      const t = await createTemplate(admin);
      const r = await api('POST', '/api/templates/' + t.id + '/preview', {
        user: admin,
        body: { parameters: {} },
      });
      assert.equal(r.status, 200);
      assert.equal(typeof r.json.html, 'string');
      assert.deepEqual(r.json.meta, { shown_count: 6, total_count: 6, row_limit: 500, truncated: false });
      assert.doesNotMatch(r.json.html, /class="report-notice"/);
      assert.match(r.json.html, /1001\.30/);
    });
    test('фільтр за датами включає межі діапазону', async () => {
      await insertFixtures();
      const ctx = await reportContext(admin, { date_from: '2026-10-15', date_to: '2026-10-31' });
      assert.deepEqual(docs(ctx), ['F-2', 'F-3']);
      assert.equal(ctx.grand_total, '500.50');
      assert.equal(ctx.total_count, 2);
    });
    test('фільтр за підрозділом — точний збіг', async () => {
      await insertFixtures();
      const ctx = await reportContext(admin, { department: 'Роздріб' });
      assert.deepEqual(docs(ctx), ['F-3', 'F-4', 'F-5', 'F-6']);
      assert.equal(ctx.grand_total, '701.00');
      assert.equal((await reportContext(admin, { department: 'Роздр' })).total_count, 0);
    });
    test('фільтр за клієнтом: підрядок без урахування регістру', async () => {
      await insertFixtures();
      assert.deepEqual(docs(await reportContext(admin, { customer: 'Весна' })), ['F-1']);
      assert.deepEqual(docs(await reportContext(admin, { customer: 'весна' })), ['F-1']);
      assert.deepEqual(docs(await reportContext(admin, { customer: 'тов' })), ['F-1']);
    });
    test('фільтр за клієнтом: символи % і _ шукаються буквально', async () => {
      await insertFixtures();
      assert.deepEqual(docs(await reportContext(admin, { customer: '%' })), ['F-4']);
      assert.deepEqual(docs(await reportContext(admin, { customer: '_' })), ['F-5']);
    });
    test('комбінація фільтрів та порядок рядків за датою (новіші першими)', async () => {
      await insertFixtures();
      const ctx = await reportContext(admin, {
        date_from: '2026-10-01',
        date_to: '2026-11-02',
        department: 'Роздріб',
        customer: 'клієнт',
      });
      assert.deepEqual(
        ctx.rows.map(r => r.document_no),
        ['F-5', 'F-6'],
      );
      assert.equal(ctx.grand_total, '0.30');
      const all = await reportContext(admin, {});
      assert.deepEqual(
        all.rows.map(r => r.document_no),
        ['F-5', 'F-6', 'F-4', 'F-3', 'F-2', 'F-1'],
      );
      assert.equal(all.rows[0].sold_at, '02.11.2026');
      assert.equal(all.rows[0].amount, '0.10');
    });
    test('порожня вибірка: нульова сума і без попередження', async () => {
      await insertFixtures();
      const ctx = await reportContext(admin, { customer: 'неіснуючий клієнт' });
      assert.equal(ctx.grand_total, '0.00');
      assert.equal(ctx.total_count, 0);
      assert.equal(ctx.rows_truncated, false);
    });
  });
});
