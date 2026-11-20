-- P2-B: налаштування змінних тегів шаблону (підпис, тип, обов'язковість, список значень, джерело).
-- Міграція лише додає колонку зі значенням за замовчуванням; наявні дані не змінюються.
-- Повторне виконання безпечне (IF NOT EXISTS).
ALTER TABLE templates ADD COLUMN IF NOT EXISTS parameter_settings jsonb NOT NULL DEFAULT '{}'::jsonb;
