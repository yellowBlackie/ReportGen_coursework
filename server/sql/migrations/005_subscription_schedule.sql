-- P2-D: повноцінний розклад розсилок. Лише додає колонки, індекс і розширює перевірку частоти;
-- наявні записи не оновлюються (значення за замовчуванням зберігають попередню поведінку:
-- щотижнева розсилка без дня тижня = понеділок, звітний період = фіксований з параметрів підписки).
-- Повторне виконання безпечне.
DO $$
DECLARE c text;
BEGIN
 -- Перевірку частоти перебудовуємо, лише якщо вона ще не дозволяє 'monthly'.
 SELECT conname INTO c FROM pg_constraint
  WHERE conrelid='subscriptions'::regclass AND contype='c' AND pg_get_constraintdef(oid) LIKE '%frequency%' AND pg_get_constraintdef(oid) NOT LIKE '%monthly%';
 IF c IS NOT NULL THEN
  EXECUTE format('ALTER TABLE subscriptions DROP CONSTRAINT %I',c);
  ALTER TABLE subscriptions ADD CONSTRAINT subscriptions_frequency_check CHECK (frequency IN ('daily','weekly','monthly'));
 END IF;
END $$;
-- День тижня ISO (1 = понеділок … 7 = неділя) для щотижневих; число місяця (1–31) для щомісячних.
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS day_of_week smallint CHECK (day_of_week BETWEEN 1 AND 7);
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS day_of_month smallint CHECK (day_of_month BETWEEN 1 AND 31);
-- Звітний період: fixed — дати з параметрів підписки (як раніше); інші — обчислюються від запланованого часу запуску.
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS report_period varchar(16) NOT NULL DEFAULT 'fixed'
 CHECK (report_period IN ('fixed','previous_day','previous_week','previous_month'));
-- Наступна спроба (запланований запуск або повтор після тимчасового збою SMTP); NULL — обчислюється планувальником.
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS next_run_at timestamptz;
-- Запланований запуск, для якого виконуються повтори, і номер повтору (0 — звичайний запуск).
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS retry_slot timestamptz;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS retry_attempt smallint NOT NULL DEFAULT 0 CHECK (retry_attempt BETWEEN 0 AND 2);
CREATE INDEX IF NOT EXISTS idx_subscriptions_next_run ON subscriptions(next_run_at) WHERE active;
