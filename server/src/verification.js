// Підтвердження email під час реєстрації (міграція 006), вмикається EMAIL_VERIFICATION_REQUIRED=true.
import { createHash, randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { pool } from './db.js';
import { createSmtpTransport } from './scheduler.js';

export const TOKEN_TTL_MIN = 30,
  RESEND_COOLDOWN_SEC = 60,
  MAX_SENDS_PER_DAY = 5;
const TOKEN_RE = /^[\w-]{43}$/;

export const verificationRequired = () => process.env.EMAIL_VERIFICATION_REQUIRED === 'true';
export const newToken = () => randomBytes(32).toString('base64url');
const hashToken = token => createHash('sha256').update(token).digest('hex');

export async function verificationSupported() {
  const { rows } = await pool.query("SELECT to_regclass('email_verifications') IS NOT NULL AS ok");
  return rows[0].ok;
}

// Новий токен замінює попередній. Повертає false, якщо не минула хвилина після листа
// або вичерпано ліміт на добу; перевірка й запис — один запит, тож паралельні запити не обійдуть ліміт.
export async function saveToken(userId, token, db = pool) {
  const { rowCount } = await db.query(
    `INSERT INTO email_verifications AS v(user_id,token_hash,expires_at,last_sent_at)
  VALUES($1,$2,now()+$3::int*interval '1 minute',now())
  ON CONFLICT (user_id) DO UPDATE SET token_hash=EXCLUDED.token_hash,expires_at=EXCLUDED.expires_at,last_sent_at=now(),
   send_count=CASE WHEN v.window_started_at<=now()-interval '1 day' THEN 1 ELSE v.send_count+1 END,
   window_started_at=CASE WHEN v.window_started_at<=now()-interval '1 day' THEN now() ELSE v.window_started_at END
  WHERE (v.last_sent_at IS NULL OR v.last_sent_at<=now()-$4::int*interval '1 second')
   AND (v.send_count<$5 OR v.window_started_at<=now()-interval '1 day')`,
    [userId, hashToken(token), TOKEN_TTL_MIN, RESEND_COOLDOWN_SEC, MAX_SENDS_PER_DAY],
  );
  return rowCount > 0;
}
// Лист не пішов — дозволяємо повторне надсилання без очікування.
export const markUnsent = userId =>
  pool.query('UPDATE email_verifications SET last_sent_at=NULL WHERE user_id=$1', [userId]);

// Потрібні і токен із листа, і пароль: лист міг прийти після чужої реєстрації з чужим паролем,
// і тоді власник пошти не повинен «підтвердити» обліковий запис, до якого має доступ інша людина.
export async function confirmEmail(token, password) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) return 'invalid';
  const hash = hashToken(token);
  const {
    rows: [row],
  } = await pool.query(
    'SELECT v.expires_at>now() AS active,u.password_hash FROM email_verifications v JOIN users u ON u.id=v.user_id WHERE v.token_hash=$1',
    [hash],
  );
  if (!row) return 'invalid';
  if (!row.active) return 'expired';
  if (typeof password !== 'string' || !(await bcrypt.compare(password, row.password_hash)))
    return 'wrong_password';
  // Токен видаляється тим самим запитом, що підтверджує email: з паралельних запитів успішний лише один.
  const confirmed = await pool.query(
    `WITH v AS (DELETE FROM email_verifications WHERE token_hash=$1 AND expires_at>now() RETURNING user_id)
  UPDATE users u SET email_verified=true,email_verified_at=now() FROM v WHERE u.id=v.user_id`,
    [hash],
  );
  return confirmed.rowCount ? 'ok' : 'invalid';
}

const BUTTON_STYLE =
  'display:inline-block;padding:13px 28px;background:#506be2;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:600';
function letter(link) {
  const html = `<!doctype html>
<html lang="uk">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Підтвердження email</title></head>
<body style="margin:0;padding:0;background:#f3f5f9;font-family:Arial,Helvetica,sans-serif;color:#1f2937">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f5f9;padding:24px 12px">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:12px">
<tr><td style="padding:28px 28px 8px;font-size:22px;font-weight:700">Report<span style="color:#506be2">Gen</span></td></tr>
<tr><td style="padding:8px 28px;font-size:16px;line-height:1.55">
<h1 style="margin:0 0 12px;font-size:20px">Підтвердіть реєстрацію</h1>
<p style="margin:0 0 20px">Ви створили обліковий запис у ReportGen. Щоб увійти до системи, підтвердіть свою електронну пошту.</p>
<p style="margin:0 0 20px"><a href="${link}" style="${BUTTON_STYLE}">Підтвердити email</a></p>
<p style="margin:0 0 12px;font-size:14px;color:#4b5563">Посилання дійсне ${TOKEN_TTL_MIN} хвилин. Якщо кнопка не працює, відкрийте цю адресу в браузері:</p>
<p style="margin:0 0 20px;font-size:13px;word-break:break-all"><a href="${link}" style="color:#506be2">${link}</a></p>
</td></tr>
<tr><td style="padding:16px 28px 28px;font-size:13px;line-height:1.5;color:#6b7280;border-top:1px solid #e5e7eb">
Якщо ви не реєструвалися в ReportGen, просто проігноруйте цей лист — обліковий запис без підтвердження не активується.
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
  const text = `ReportGen — підтвердження реєстрації

Щоб увійти до системи, підтвердіть електронну пошту за посиланням (дійсне ${TOKEN_TTL_MIN} хвилин):
${link}

Якщо ви не реєструвалися в ReportGen, просто проігноруйте цей лист.`;
  return { html, text };
}

// Токен — у фрагменті (#), тож браузер не передає його серверу фронтенду й у Referer.
export async function sendVerificationEmail(email, token) {
  if (!process.env.SMTP_HOST) throw new Error('SMTP not configured');
  const link = `${process.env.FRONTEND_URL || 'http://localhost:5173'}/#verify=${token}`;
  await createSmtpTransport().sendMail({
    from: process.env.SMTP_FROM,
    to: email,
    subject: 'Підтвердіть електронну пошту в ReportGen',
    ...letter(link),
  });
}
