// Видалення облікового запису не зачіпає чужих даних: шаблони, якими користуються інші, архівуються,
// а чужі підписки на них призупиняються. Власні дані видаляються в тій самій транзакції.
import { query } from './db.js';
import { HttpError } from './errors.js';

// Без міграцій 003 і 004 видалення заборонене, інакше каскад видалив би шаблони й чужі підписки.
export async function accountDeletionSupported() {
  const { rows } = await query(`SELECT
  EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='templates' AND column_name='deleted_at') AS archive,
  EXISTS(SELECT 1 FROM pg_constraint c JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=ANY(c.conkey)
   WHERE c.conrelid='templates'::regclass AND c.contype='f' AND a.attname='owner_id' AND c.confdeltype='n' AND NOT a.attnotnull) AS owner_nullable`);
  return rows[0].archive && rows[0].owner_nullable;
}
export async function requireAccountDeletion() {
  if (!(await accountDeletionSupported()))
    throw new HttpError(
      503,
      'Видалення облікового запису тимчасово недоступне: застосуйте міграції БД (npm run db:migrate)',
    );
}

export async function deleteAccountData(client, userId) {
  // Паралельні архівування, підписки й редагування чекають завершення.
  await client.query('SELECT id FROM templates WHERE owner_id=$1 FOR UPDATE', [userId]);
  // Інакше планувальник міг би додати запис журналу між його очищенням і видаленням підписок.
  const ownSubscriptions = (
    await client.query('SELECT id FROM subscriptions WHERE user_id=$1 FOR UPDATE', [userId])
  ).rows.map(r => r.id);
  const ownReports = await client.query('DELETE FROM reports WHERE user_id=$1', [userId]);
  // IS DISTINCT FROM враховує й знеособлені записи раніше видалених користувачів.
  const { rows: templates } = await client.query(
    `SELECT t.id,
   (t.is_published
    OR EXISTS(SELECT 1 FROM subscriptions s WHERE s.template_id=t.id AND s.user_id<>$1)
    OR EXISTS(SELECT 1 FROM reports r WHERE r.template_id=t.id AND r.user_id IS DISTINCT FROM $1)) AS shared
  FROM templates t WHERE t.owner_id=$1`,
    [userId],
  );
  const shared = templates.filter(t => t.shared).map(t => t.id),
    privateIds = templates.filter(t => !t.shared).map(t => t.id);
  let pausedSubscriptions = 0;
  if (shared.length) {
    await client.query(
      'UPDATE templates SET deleted_at=COALESCE(deleted_at,now()),is_published=false,updated_at=now() WHERE id=ANY($1::uuid[])',
      [shared],
    );
    pausedSubscriptions = (
      await client.query(
        'UPDATE subscriptions SET active=false WHERE template_id=ANY($1::uuid[]) AND user_id<>$2 AND active',
        [shared, userId],
      )
    ).rowCount;
  }
  if (privateIds.length) await client.query('DELETE FROM templates WHERE id=ANY($1::uuid[])', [privateIds]);
  // FK mail_logs → subscriptions має ON DELETE SET NULL, тому журнали власних підписок видаляємо явно.
  const ownLogs = ownSubscriptions.length
    ? (await client.query('DELETE FROM mail_logs WHERE subscription_id=ANY($1::uuid[])', [ownSubscriptions]))
        .rowCount
    : 0;
  const deleted = await client.query('DELETE FROM users WHERE id=$1', [userId]);
  if (!deleted.rowCount) throw new HttpError(404, 'Обліковий запис не знайдено');
  return {
    archived_templates: shared.length,
    deleted_templates: privateIds.length,
    paused_subscriptions: pausedSubscriptions,
    deleted_reports: ownReports.rowCount,
    deleted_mail_logs: ownLogs,
  };
}
