-- P2-C: м'яке видалення (архівування) шаблонів. Шаблон не видаляється з БД, тому історія звітів
-- зберігає зв'язок і назву, а підписки лише призупиняються застосунком (не видаляються).
-- Міграція лише додає колонки та індекс; наявні дані не змінюються. Повторне виконання безпечне.
ALTER TABLE templates ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
ALTER TABLE templates ADD COLUMN IF NOT EXISTS deleted_by uuid REFERENCES users(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_templates_deleted_at ON templates(deleted_at);
