import 'dotenv/config';
import app from './app.js';
import { pool } from './db.js';
import { startScheduler } from './scheduler.js';

// Перевірка конфігурації до підключення до БД і запуску планувальника: без надійного JWT_SECRET вхід
// у систему неможливий, тож сервер не запускається взагалі (а не падає на першому вході).
if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
  console.error('JWT_SECRET має містити щонайменше 32 символи (server/.env або змінні середовища хостингу)');
  process.exit(1);
}
// Пулер Neon (PgBouncer, режим транзакцій) не підтримує session-level advisory-блокувань, на яких тримається
// захист планувальника від дублювання листів, — потрібне пряме підключення.
if (/-pooler\./.test(process.env.DATABASE_URL)) {
  console.warn('DATABASE_URL вказує на пулер Neon: для планувальника розсилок потрібне пряме підключення');
}

const port = Number(process.env.PORT || 4000);
try {
  await pool.query('SELECT 1');
  app.listen(port, () => console.log(`ReportGen API http://localhost:${port}`));
  startScheduler();
} catch (err) {
  console.error('Cannot connect to PostgreSQL:', err.message);
  process.exitCode = 1;
  await pool.end();
}
