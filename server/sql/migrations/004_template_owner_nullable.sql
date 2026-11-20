-- P2-C.1: видалення облікового запису більше не видаляє каскадно шаблони (а через них — чужі підписки).
-- 1) Архівний шаблон може існувати без власника (owner_id = NULL).
-- 2) Зовнішній ключ templates.owner_id → users змінюється з ON DELETE CASCADE на ON DELETE SET NULL.
-- Застосунок перед видаленням користувача сам архівує або видаляє його шаблони; SET NULL — захист на рівні БД.
-- Дані не змінюються. Повторне виконання безпечне: ключ перебудовується, лише якщо він ще CASCADE.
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
