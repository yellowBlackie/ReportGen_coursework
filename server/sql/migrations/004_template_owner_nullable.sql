-- Видалення облікового запису не повинно каскадно видаляти шаблони, а через них — чужі підписки.
-- Застосунок сам архівує чи видаляє шаблони; SET NULL — захист на рівні БД.
-- Ключ перебудовується, лише якщо він ще CASCADE.
ALTER TABLE templates ALTER COLUMN owner_id DROP NOT NULL;
DO $$
DECLARE fk text;
BEGIN
 SELECT c.conname INTO fk FROM pg_constraint c
  JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=ANY(c.conkey)
  WHERE c.conrelid='templates'::regclass AND c.contype='f' AND a.attname='owner_id' AND c.confdeltype='c';
 IF fk IS NOT NULL THEN
  EXECUTE format('ALTER TABLE templates DROP CONSTRAINT %I',fk);
  ALTER TABLE templates ADD CONSTRAINT templates_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE SET NULL;
 END IF;
END $$;
