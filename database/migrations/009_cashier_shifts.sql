-- SUSHI-OPS-005: Branch cashier shift opening, cash movements, and immutable closing snapshots

CREATE TABLE IF NOT EXISTS cashier_shifts (
  id SERIAL PRIMARY KEY,
  branch_name VARCHAR(120) NOT NULL,
  drawer_id VARCHAR(80) NOT NULL,
  currency VARCHAR(10) NOT NULL DEFAULT 'USD',
  status VARCHAR(20) NOT NULL DEFAULT 'OPEN',
  opened_by VARCHAR(64) NOT NULL,
  opened_by_email VARCHAR(255) NULL,
  opened_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  opening_float NUMERIC(12, 2) NOT NULL CHECK (opening_float >= 0),
  closed_by VARCHAR(64) NULL,
  closed_by_email VARCHAR(255) NULL,
  closed_at TIMESTAMP NULL,
  counted_cash NUMERIC(12, 2) NULL,
  expected_cash NUMERIC(12, 2) NULL,
  cash_variance NUMERIC(12, 2) NULL,
  variance_explanation TEXT NULL,
  closing_snapshot_json JSONB NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_cashier_shifts_one_open_per_drawer
  ON cashier_shifts (branch_name, drawer_id)
  WHERE status = 'OPEN';

CREATE TABLE IF NOT EXISTS shift_cash_movements (
  id SERIAL PRIMARY KEY,
  shift_id INTEGER NOT NULL REFERENCES cashier_shifts(id) ON DELETE CASCADE,
  branch_name VARCHAR(120) NOT NULL,
  drawer_id VARCHAR(80) NOT NULL,
  movement_type VARCHAR(20) NOT NULL CHECK (movement_type IN ('CASH_IN', 'CASH_OUT')),
  amount NUMERIC(12, 2) NOT NULL CHECK (amount > 0),
  currency VARCHAR(10) NOT NULL DEFAULT 'USD',
  reason TEXT NOT NULL,
  operator_id VARCHAR(64) NOT NULL,
  operator_role VARCHAR(32) NOT NULL,
  operator_email VARCHAR(255) NULL,
  idempotency_key VARCHAR(120) NULL UNIQUE,
  recorded_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

ALTER TABLE customer_receipts
  ADD COLUMN IF NOT EXISTS shift_id INTEGER NULL REFERENCES cashier_shifts(id),
  ADD COLUMN IF NOT EXISTS cash_drawer_id VARCHAR(80) NULL;

ALTER TABLE refund_payouts
  ADD COLUMN IF NOT EXISTS shift_id INTEGER NULL REFERENCES cashier_shifts(id);
