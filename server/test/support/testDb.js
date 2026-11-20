// Підготовка ОКРЕМОЇ тестової бази даних для інтеграційних тестів.
// Робоча база ніколи не використовується: назва тестової БД повинна закінчуватися на "_test"
// і відрізнятися від назви робочої БД із DATABASE_URL.
import 'dotenv/config';
import { applySchema } from '../../src/schema.js';
import pg from 'pg';

const SAFE_TEST_DB_NAME = /^[a-z0-9_]+_test$/;
const dbName = url => decodeURIComponent(new URL(url).pathname.slice(1));

export function resolveTestDatabaseUrl(env = process.env) {
  if (env.TEST_DATABASE_URL) return env.TEST_DATABASE_URL;
  if (!env.DATABASE_URL) return null;
  const url = new URL(env.DATABASE_URL);
  url.pathname = '/' + encodeURIComponent(dbName(env.DATABASE_URL) + '_test');
  return url.toString();
}

export function assertSafeTestDatabase(testUrl, workingUrl) {
  const name = dbName(testUrl);
  if (!SAFE_TEST_DB_NAME.test(name))
    throw new Error(`Відмова: назва тестової БД "${name}" повинна закінчуватися на _test`);
  if (workingUrl && name === dbName(workingUrl)) throw new Error('Відмова: тестова БД збігається з робочою');
  return name;
}

// Створює тестову БД (якщо її немає), застосовує schema.sql і перемикає process.env.DATABASE_URL
// на тестову БД. Викликати ДО імпорту src/db.js.
export async function prepareTestDatabase() {
  const workingUrl = process.env.DATABASE_URL;
  const testUrl = resolveTestDatabaseUrl();
  if (!testUrl) return { ok: false, reason: 'не задано DATABASE_URL або TEST_DATABASE_URL' };
  const name = assertSafeTestDatabase(testUrl, workingUrl);

  const maintenanceUrl = new URL(testUrl);
  maintenanceUrl.pathname = '/postgres';
  const admin = new pg.Client({ connectionString: maintenanceUrl.toString(), connectionTimeoutMillis: 3000 });
  try {
    await admin.connect();
  } catch (err) {
    return { ok: false, reason: `PostgreSQL недоступний (${err.code || err.message})` };
  }
  try {
    const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname=$1', [name]);
    if (!exists.rowCount) await admin.query(`CREATE DATABASE "${name}"`); // name перевірено регулярним виразом
  } finally {
    await admin.end();
  }

  const client = new pg.Client({ connectionString: testUrl });
  await client.connect();
  try {
    await applySchema(client);
  } finally {
    // schema.sql + sql/migrations — лише для тестової БД
    await client.end();
  }

  process.env.DATABASE_URL = testUrl;
  return { ok: true, name };
}
