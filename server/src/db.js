import pg from 'pg';
import 'dotenv/config';
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL must be set in server/.env');
export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: 10,
  connectionTimeoutMillis: 5000,
});
// Сервер БД може розірвати з'єднання (Neon — коли вузол засинає після простою, PostgreSQL — під час перезапуску).
// Без обробника подія error завершила б процес — і для неактивних з'єднань пулу, і для виданих (транзакція,
// з'єднання планувальника з advisory-блокуванням) між їхніми запитами. Запит, що виконувався, отримає помилку
// як звичайно, а пул відкине розірване з'єднання.
const logLostConnection = err => console.error("PostgreSQL: з'єднання розірвано:", err.message);
pool.on('error', logLostConnection);
pool.on('connect', client => client.on('error', logLostConnection));
export const query = (sql, params = []) => pool.query(sql, params);
// Виконує fn(client) в одній транзакції: COMMIT при успіху, ROLLBACK при будь-якій помилці.
export async function withTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
