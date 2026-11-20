// Видалення облікового запису без каскадного видалення чужих даних.
// Виконується в одній транзакції (разом із перевіркою «останнього адміністратора»):
//  1) власна історія звітів користувача видаляється (персональні параметри);
//  2) шаблони, на які спираються інші (опубліковані, з підписками або історією інших користувачів),
//     архівуються, а підписки інших користувачів на них призупиняються (не видаляються);
//  3) приватні чернетки, якими ніхто інший не користувався, видаляються;
//  4) журнали розсилок ВЛАСНИХ підписок видаляються (у тексті помилок SMTP може бути email користувача);
//     журнали підписок інших користувачів не змінюються;
//  5) користувач видаляється: його власні підписки — каскадно, owner_id архівних шаблонів стає NULL.
import { query } from './db.js';
import { HttpError } from './errors.js';

// Потрібні міграції 003 (архів) і 004 (owner_id може бути NULL, ON DELETE SET NULL). Без них видалення
// облікового запису заборонене, щоб не повторилося каскадне видалення шаблонів і чужих підписок.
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
  // Блокування рядків шаблонів користувача: паралельні архівування, підписки й редагування чекають завершення.
  await client.query('SELECT id FROM templates WHERE owner_id=$1 FOR UPDATE', [userId]);
  // Блокування власних підписок: планувальник не зможе додати новий запис журналу між його очищенням і
  // видаленням підписок (інакше лишився б запис без підписки з персональними даними).
  const ownSubscriptions = (
    await client.query('SELECT id FROM subscriptions WHERE user_id=$1 FOR UPDATE', [userId])
  ).rows.map(r => r.id);
  const ownReports = await client.query('DELETE FROM reports WHERE user_id=$1', [userId]);
  // Шаблон потрібен іншим, якщо він опублікований або має підписки чи історію інших користувачів
  // (зокрема знеособлені записи раніше видалених користувачів).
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
  // Лише журнали власних підписок (за точним переліком ID); зовнішній ключ mail_logs → subscriptions має
  // ON DELETE SET NULL і сам журнали не видаляє, тому чужі записи не зачіпаються.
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
