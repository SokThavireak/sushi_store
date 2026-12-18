-- Website ordering workflow: delivery/pickup fulfillment, branch schedule validation,
-- cashier confirmation gate, website Telegram linking, and reliable notification outbox.
-- Safe to run multiple times (idempotent).

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS fulfillment_type VARCHAR(20) NOT NULL DEFAULT 'pickup',
  ADD COLUMN IF NOT EXISTS delivery_location TEXT NULL,
  ADD COLUMN IF NOT EXISTS customer_phone VARCHAR(40) NULL,
  ADD COLUMN IF NOT EXISTS requested_time TIMESTAMP NULL,
  ADD COLUMN IF NOT EXISTS requested_time_local VARCHAR(40) NULL,
  ADD COLUMN IF NOT EXISTS requires_cashier_confirmation BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS confirmed_at TIMESTAMP NULL,
  ADD COLUMN IF NOT EXISTS confirmed_by VARCHAR(64) NULL;

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS phone VARCHAR(40) NULL,
  ADD COLUMN IF NOT EXISTS telegram_chat_id BIGINT NULL,
  ADD COLUMN IF NOT EXISTS telegram_link_token VARCHAR(128) NULL,
  ADD COLUMN IF NOT EXISTS telegram_link_expires_at TIMESTAMP NULL;

CREATE TABLE IF NOT EXISTS telegram_notifications (
  id SERIAL PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  telegram_chat_id BIGINT NULL,
  notification_type VARCHAR(40) NOT NULL,
  payload_text TEXT NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NULL,
  next_retry_at TIMESTAMP NULL,
  sent_at TIMESTAMP NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (order_id, notification_type)
);

CREATE INDEX IF NOT EXISTS idx_telegram_notifications_retry
  ON telegram_notifications (status, next_retry_at);
