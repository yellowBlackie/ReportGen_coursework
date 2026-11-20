// Зміни, що можуть залишити систему без активного адміністратора, виконуються під спільним
// advisory-блокуванням, щоб паралельні запити не пройшли перевірку одночасно.
import { withTransaction } from './db.js';
import { HttpError } from './errors.js';

const ADMIN_CHANGE_LOCK = 720503;
const countActiveAdmins = async client =>
  (await client.query("SELECT count(*)::int AS n FROM users WHERE role='admin' AND NOT is_blocked")).rows[0]
    .n;

// Відкочуємо з 409, лише якщо активні адміністратори були до зміни, а після неї зникли.
export function withAdminGuard(change, message) {
  return withTransaction(async client => {
    await client.query('SELECT pg_advisory_xact_lock($1)', [ADMIN_CHANGE_LOCK]);
    const before = await countActiveAdmins(client);
    const result = await change(client);
    if (before > 0 && (await countActiveAdmins(client)) === 0) throw new HttpError(409, message);
    return result;
  });
}

// Роль чи статус ініціатора могли змінитися паралельним запитом після middleware auth.
export async function assertActingAdmin(client, userId) {
  const { rowCount } = await client.query(
    "SELECT 1 FROM users WHERE id=$1 AND role='admin' AND NOT is_blocked",
    [userId],
  );
  if (!rowCount) throw new HttpError(403, 'Недостатньо прав');
}
