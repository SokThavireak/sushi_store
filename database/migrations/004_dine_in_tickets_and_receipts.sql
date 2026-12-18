-- Dine-in workflow: preparation notes, single chef ticket per order (no prices/payment data),
-- single customer receipt per settled order, and idempotent counter order fingerprint.
-- Safe to run multiple times (idempotent).

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS preparation_notes TEXT NULL;

CREATE TABLE IF NOT EXISTS chef_tickets (
  id SERIAL PRIMARY KEY,
  order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  ticket_number VARCHAR(40) NOT NULL UNIQUE,
  branch VARCHAR(120) NOT NULL,
  table_number VARCHAR(40) NOT NULL,
  items_json JSONB NOT NULL,
  preparation_notes TEXT NULL,
  issued_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS customer_receipts (
  id SERIAL PRIMARY KEY,
  order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  receipt_number VARCHAR(40) NOT NULL UNIQUE,
  branch VARCHAR(120) NULL,
  table_number VARCHAR(40) NULL,
  fulfillment_type VARCHAR(20) NOT NULL DEFAULT 'dine_in',
  items_json JSONB NOT NULL,
  total_amount NUMERIC(12, 2) NOT NULL,
  currency VARCHAR(10) NOT NULL DEFAULT 'USD',
  payment_method VARCHAR(30) NOT NULL,
  tran_id VARCHAR(40) NULL,
  apv VARCHAR(64) NULL,
  settled_by VARCHAR(64) NULL,
  paid_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  issued_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_unique_counter_fingerprint
  ON orders (user_id, checkout_fingerprint)
  WHERE order_channel = 'counter' AND checkout_fingerprint IS NOT NULL;
