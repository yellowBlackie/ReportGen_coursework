-- М'яке видалення шаблонів: історія звітів зберігає зв'язок, а підписки застосунок лише призупиняє.
ALTER TABLE templates ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
ALTER TABLE templates ADD COLUMN IF NOT EXISTS deleted_by uuid REFERENCES users(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_templates_deleted_at ON templates(deleted_at);
