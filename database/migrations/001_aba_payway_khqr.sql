-- SUSHI-PAY-001: Durable ABA PayWay KHQR payment & order channel schema
-- Safe to run multiple times (idempotent).
-- Historical orders are NOT upgraded to verified PAID; they remain counter/UNPAID unless settled via verified workflow.

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS order_channel VARCHAR(20) NOT NULL DEFAULT 'counter',
  ADD COLUMN IF NOT EXISTS payment_status VARCHAR(30) NOT NULL DEFAULT 'UNPAID',
  ADD COLUMN IF NOT EXISTS currency VARCHAR(10) NOT NULL DEFAULT 'USD',
  ADD COLUMN IF NOT EXISTS paid_at TIMESTAMP NULL,
  ADD COLUMN IF NOT EXISTS released_to_kitchen_at TIMESTAMP NULL,
  ADD COLUMN IF NOT EXISTS checkout_fingerprint VARCHAR(128) NULL;

CREATE TABLE IF NOT EXISTS payment_transactions (
  id SERIAL PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  provider VARCHAR(30) NOT NULL DEFAULT 'ABA_PAYWAY',
  payment_option VARCHAR(30) NOT NULL DEFAULT 'abapay_khqr',
  tran_id VARCHAR(40) NOT NULL UNIQUE,
  merchant_id VARCHAR(64) NOT NULL,
  amount NUMERIC(12, 2) NOT NULL,
  currency VARCHAR(10) NOT NULL DEFAULT 'USD',
  status VARCHAR(30) NOT NULL DEFAULT 'PENDING',
  provider_status_code VARCHAR(32) NULL,
  provider_payment_status VARCHAR(64) NULL,
  apv VARCHAR(64) NULL,
  qr_string TEXT NULL,
  qr_image TEXT NULL,
  abapay_deeplink TEXT NULL,
  app_store TEXT NULL,
  play_store TEXT NULL,
  expires_at TIMESTAMP NULL,
  last_checked_at TIMESTAMP NULL,
  verified_at TIMESTAMP NULL,
  raw_provider_status JSONB NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_payment_transactions_order_id
  ON payment_transactions (order_id);

DO $$
BEGIN
  -- Only create legacy single-active-tx index when migration 011's split indexes are not yet present.
  -- Allows rerunning the full 001-011 migration sequence safely on already-upgraded DBs with multiple APPROVED excess rows.
  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = current_schema()
      AND indexname = 'idx_payment_tx_unique_order_payment_approved'
  ) THEN
    CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_tx_unique_active_order
      ON payment_transactions (order_id)
      WHERE status IN ('PENDING', 'APPROVED');
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_unique_active_online_fingerprint
  ON orders (user_id, checkout_fingerprint)
  WHERE order_channel = 'online' AND payment_status = 'PENDING' AND checkout_fingerprint IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_orders_channel_payment_status
  ON orders (order_channel, payment_status, released_to_kitchen_at);
