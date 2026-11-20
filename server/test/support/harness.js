// Спільна інфраструктура інтеграційних тестів: окрема тестова БД, сервер API на випадковому порту,
// створення користувачів і HTTP-запити. Робоча БД не використовується (див. testDb.js).
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { prepareTestDatabase } from './testDb.js';

export const PASSWORD = 'Correct-horse-42';
const INTERNAL_DETAILS =
  /SyntaxError|uuid|position|stack|node_modules|TypeError|Cannot read|syntax|Error:|\bat\s\S+\s\(/i;

// env застосовується ДО імпорту app.js, бо ліміти зчитуються під час завантаження модулів.
export async function createHarness(env = {}) {
  process.env.JWT_SECRET = 'reportgen-integration-tests-only-secret-0123456789';
  Object.assign(process.env, env);
  const setup = await prepareTestDatabase();
  if (!setup.ok) return { skip: `Інтеграційні тести пропущено: ${setup.reason}` };
  const { default: app } = await import('../../src/app.js');
  const { pool, query } = await import('../../src/db.js');
  const hash = await bcrypt.hash(PASSWORD, 4);
  let server, base;

  const h = {
    skip: false,
    app,
    pool,
    query,
    async start() {
      const db = (await query('SELECT current_database() AS d')).rows[0].d;
      assert.match(db, /_test$/, 'тести дозволено запускати лише на тестовій БД');
      server = app.listen(0);
      base = 'http://127.0.0.1:' + server.address().port;
    },
    async stop() {
      server?.close();
      await pool.end();
    },
    resetDb: () =>
      query('TRUNCATE mail_logs,subscriptions,reports,templates,sales,users RESTART IDENTITY CASCADE'),
    async createUser(email, { role = 'user', blocked = false } = {}) {
      const { rows } = await query(
        'INSERT INTO users(email,password_hash,role,is_blocked) VALUES($1,$2,$3,$4) RETURNING id,email,role,is_blocked,token_version',
        [email, hash, role, blocked],
      );
      return rows[0];
    },
    cookieFor: u =>
      'reportgen_session=' +
      jwt.sign({ sub: u.id, version: u.token_version }, process.env.JWT_SECRET, {
        expiresIn: '5m',
        issuer: 'reportgen',
      }),
    async api(method, path, { user, body, raw, headers = {} } = {}) {
      const hdrs = { ...headers };
      if (user) hdrs.cookie = h.cookieFor(user);
      let payload;
      if (raw !== undefined) {
        payload = raw;
        hdrs['content-type'] ??= 'application/json';
      } else if (body instanceof FormData) payload = body;
      else if (body !== undefined) {
        payload = JSON.stringify(body);
        hdrs['content-type'] = 'application/json';
      }
      const res = await fetch(base + path, { method, headers: hdrs, body: payload });
      const buffer = Buffer.from(await res.arrayBuffer());
      const text = buffer.toString('utf8');
      let json;
      try {
        json = JSON.parse(text);
      } catch {}
      return { status: res.status, headers: res.headers, json, text, buffer };
    },
    assertSafeError(r, status) {
      assert.equal(r.status, status, r.text);
      assert.equal(typeof r.json?.error, 'string', r.text);
      assert.doesNotMatch(r.text, INTERNAL_DETAILS);
    },
    async createTemplate(user, { published = false } = {}) {
      const blocks = [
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
      const r = await h.api('POST', '/api/templates', {
        user,
        body: { name: 'Тестовий шаблон', blocks, is_published: published },
      });
      assert.equal(r.status, 201, r.text);
      return r.json.template;
    },
  };
  return h;
}

export function chromeAvailable() {
  const path =
    process.env.PUPPETEER_EXECUTABLE_PATH || (process.platform === 'win32' ? '' : '/usr/bin/chromium');
  return Boolean(path) && existsSync(path);
}
