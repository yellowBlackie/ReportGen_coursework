-- Підтвердження email. DEFAULT true: наявні облікові записи вважаються підтвердженими й не втрачають доступ.
-- Непідтверджені записи з'являються лише при EMAIL_VERIFICATION_REQUIRED=true.
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified boolean NOT NULL DEFAULT true;
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified_at timestamptz;
-- Один діючий токен на користувача, у БД лише його SHA-256. last_sent_at = NULL — лист не вдалося надіслати.
-- send_count і window_started_at обмежують кількість листів за добу.
CREATE TABLE IF NOT EXISTS email_verifications (
 user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
 token_hash char(64) NOT NULL UNIQUE,
 expires_at timestamptz NOT NULL,
 last_sent_at timestamptz,
 send_count smallint NOT NULL DEFAULT 1,
 window_started_at timestamptz NOT NULL DEFAULT now()
);
