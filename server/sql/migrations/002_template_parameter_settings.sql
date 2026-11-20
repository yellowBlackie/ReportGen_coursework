-- Налаштування тегів шаблону: підпис, тип, обов'язковість, список значень, джерело.
ALTER TABLE templates ADD COLUMN IF NOT EXISTS parameter_settings jsonb NOT NULL DEFAULT '{}'::jsonb;
