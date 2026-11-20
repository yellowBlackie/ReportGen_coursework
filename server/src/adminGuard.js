// Гарантія, що в системі завжди лишається щонайменше один активний (незаблокований) адміністратор.
// Усі операції, які можуть зменшити кількість активних адміністраторів (зміна ролі, блокування,
// видалення акаунта), виконуються в транзакції під спільним advisory-блокуванням, тому паралельні
// запити не можуть одночасно «пройти» перевірку й залишити систему без адміністратора.
import { withTransaction } from './db.js';
import { HttpError } from './errors.js';

const ADMIN_CHANGE_LOCK = 720503;
const countActiveAdmins = async client =>
  (await client.query("SELECT count(*)::int AS n FROM users WHERE role='admin' AND NOT is_blocked")).rows[0]
    .n;

// change(client) виконує зміну всередині транзакції. Якщо до зміни активні адміністратори були,
// а після неї не лишилося жодного, транзакція відкочується з помилкою 409.
export function withAdminGuard(change, message) {
  return withTransaction(async client => {
    await client.query('SELECT pg_advisory_xact_lock($1)', [ADMIN_CHANGE_LOCK]);
    const before = await countActiveAdmins(client);
    const result = await change(client);
    if (before > 0 && (await countActiveAdmins(client)) === 0) throw new HttpError(409, message);
    return result;
  });
}

// Повторна перевірка прав під блокуванням: роль або статус ініціатора могли змінитися
// паралельним запитом після проходження middleware auth.
export async function assertActingAdmin(client, userId) {
  const { rowCount } = await client.query(
    "SELECT 1 FROM users WHERE id=$1 AND role='admin' AND NOT is_blocked",
    [userId],
  );
  if (!rowCount) throw new HttpError(403, 'Недостатньо прав');
}
