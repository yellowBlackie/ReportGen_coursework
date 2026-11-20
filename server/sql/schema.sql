CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE TABLE IF NOT EXISTS users (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 email varchar(255) NOT NULL UNIQUE,
 password_hash text NOT NULL,
 role varchar(10) NOT NULL DEFAULT 'user' CHECK (role IN ('user','admin')),
 is_blocked boolean NOT NULL DEFAULT false,
 token_version integer NOT NULL DEFAULT 0,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS templates (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 name varchar(180) NOT NULL,
 description text NOT NULL DEFAULT '',
 owner_id uuid REFERENCES users(id) ON DELETE SET NULL, -- NULL: власника видалено, шаблон в архіві (міграція 004)
 source_type varchar(12) NOT NULL CHECK (source_type IN ('builder','html','docx')),
 content_html text NOT NULL,
 blocks jsonb NOT NULL DEFAULT '[]'::jsonb,
 variables jsonb NOT NULL DEFAULT '[]'::jsonb,
 parameter_settings jsonb NOT NULL DEFAULT '{}'::jsonb,
 deleted_at timestamptz,
 deleted_by uuid REFERENCES users(id) ON DELETE SET NULL,
 is_published boolean NOT NULL DEFAULT false,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS sales (
 id bigserial PRIMARY KEY,
 document_no varchar(30) NOT NULL UNIQUE,
 customer varchar(150) NOT NULL,
 department varchar(120) NOT NULL,
 amount numeric(12,2) NOT NULL CHECK (amount >= 0),
 sold_at date NOT NULL
);
CREATE TABLE IF NOT EXISTS reports (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 user_id uuid REFERENCES users(id) ON DELETE SET NULL,
 template_id uuid REFERENCES templates(id) ON DELETE SET NULL,
 filename varchar(255) NOT NULL,
 parameters jsonb NOT NULL DEFAULT '{}'::jsonb,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS subscriptions (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 template_id uuid NOT NULL REFERENCES templates(id) ON DELETE CASCADE,
 frequency varchar(10) NOT NULL CHECK (frequency IN ('daily','weekly','monthly')),
 day_of_week smallint CHECK (day_of_week BETWEEN 1 AND 7),
 day_of_month smallint CHECK (day_of_month BETWEEN 1 AND 31),
 report_period varchar(16) NOT NULL DEFAULT 'fixed' CHECK (report_period IN ('fixed','previous_day','previous_week','previous_month')),
 next_run_at timestamptz,
 retry_slot timestamptz,
 retry_attempt smallint NOT NULL DEFAULT 0 CHECK (retry_attempt BETWEEN 0 AND 2),
 send_at char(5) NOT NULL DEFAULT '09:00',
 parameters jsonb NOT NULL DEFAULT '{}'::jsonb,
 active boolean NOT NULL DEFAULT true,
 last_run_key varchar(32),
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS mail_logs (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 subscription_id uuid REFERENCES subscriptions(id) ON DELETE SET NULL,
 status varchar(16) NOT NULL,
 details text,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sales_date ON sales(sold_at);
CREATE INDEX IF NOT EXISTS idx_templates_owner ON templates(owner_id);
CREATE INDEX IF NOT EXISTS idx_subscriptions_active ON subscriptions(active);
