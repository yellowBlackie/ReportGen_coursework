// Правило для нового пароля (реєстрація) — те саме, що на сервері (server/src/app.js, POST /api/auth/register).
// bcrypt враховує лише перші 72 байти UTF-8: довший пароль було б непомітно обрізано, тому він не приймається.
// Кирилиця займає 2 байти на символ, емодзі — 4, тож межа в символах залежить від мови пароля.
export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_BYTES = 72;

export const utf8Length = text => new TextEncoder().encode(text).length;

// Текст помилки або null, якщо пароль допустимий.
export function newPasswordProblem(password) {
  if (password.length < PASSWORD_MIN_LENGTH)
    return `Пароль має містити щонайменше ${PASSWORD_MIN_LENGTH} символів`;
  if (utf8Length(password) > PASSWORD_MAX_BYTES)
    return `Пароль задовгий: не більше ${PASSWORD_MAX_BYTES} байт (72 латинські літери чи цифри або 36 символів кирилицею)`;
  return null;
}
