import 'dotenv/config';
import app from './app.js';
import { pool } from './db.js';
import { startScheduler } from './scheduler.js';
import { verificationRequired, verificationSupported } from './verification.js';

// Без надійного JWT_SECRET вхід неможливий, тому сервер не стартує взагалі.
if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
  console.error('JWT_SECRET має містити щонайменше 32 символи (server/.env або змінні середовища хостингу)');
  process.exit(1);
}
// Відповіді 403 на неправильний секрет не обмежуються лімітами, тому короткий секрет можна підібрати.
if (process.env.ORIGIN_SECRET && process.env.ORIGIN_SECRET.length < 32) {
  console.error('ORIGIN_SECRET має містити щонайменше 32 символи (наприклад, openssl rand -hex 32)');
  process.exit(1);
}
// Пулер Neon у режимі транзакцій не підтримує session-level advisory-блокувань, на яких тримається
// захист від дублювання листів, тому потрібне пряме підключення.
if (/-pooler\./.test(process.env.DATABASE_URL)) {
  console.warn('DATABASE_URL вказує на пулер Neon: для планувальника розсилок потрібне пряме підключення');
}

const port = Number(process.env.PORT || 4000);
try {
  await pool.query('SELECT 1');
  if (verificationRequired()) {
    if (!(await verificationSupported()))
      throw new Error(
        'EMAIL_VERIFICATION_REQUIRED=true, але міграцію 006 не застосовано (npm run db:migrate)',
      );
    if (!process.env.SMTP_HOST) console.warn('Підтвердження email увімкнено, але SMTP_HOST не задано');
  }
  app.listen(port, () => console.log(`ReportGen API http://localhost:${port}`));
  startScheduler();
} catch (err) {
  console.error('Cannot start ReportGen API:', err.message);
  process.exitCode = 1;
  await pool.end();
}
