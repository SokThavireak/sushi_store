-- SUSHI-OPS-002: Cancellation metadata, branch-scoped refund cases, and refund payout ledger

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS cancelled_by VARCHAR(64) NULL,
  ADD COLUMN IF NOT EXISTS cancelled_by_role VARCHAR(32) NULL,
  ADD COLUMN IF NOT EXISTS cancelled_by_email VARCHAR(255) NULL,
  ADD COLUMN IF NOT EXISTS cancellation_reason TEXT NULL,
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMP NULL;

CREATE TABLE IF NOT EXISTS refund_cases (
  id SERIAL PRIMARY KEY,
  order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  branch VARCHAR(120) NOT NULL,
  original_payment_method VARCHAR(30) NOT NULL,
  original_tran_id VARCHAR(64) NULL,
  original_apv VARCHAR(64) NULL,
  original_paid_amount NUMERIC(12, 2) NOT NULL CHECK (original_paid_amount > 0),
  amount_owed NUMERIC(12, 2) NOT NULL CHECK (amount_owed >= 0),
  refunded_amount NUMERIC(12, 2) NOT NULL DEFAULT 0 CHECK (refunded_amount >= 0),
  currency VARCHAR(10) NOT NULL DEFAULT 'USD',
  is_partial BOOLEAN NOT NULL DEFAULT FALSE,
  status VARCHAR(30) NOT NULL DEFAULT 'REFUND_REQUIRED',
  reason TEXT NOT NULL,
  responsible_user_id VARCHAR(64) NULL,
  responsible_role VARCHAR(32) NULL,
  responsible_email VARCHAR(255) NULL,
  approved_by VARCHAR(64) NULL,
  approved_at TIMESTAMP NULL,
  refund_method VARCHAR(30) NULL,
  confirmation_reference VARCHAR(120) NULL,
  evidence_note TEXT NULL,
  cash_drawer_id VARCHAR(80) NULL,
  completed_by VARCHAR(64) NULL,
  completed_by_email VARCHAR(255) NULL,
  completed_at TIMESTAMP NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK (refunded_amount <= original_paid_amount)
);

CREATE TABLE IF NOT EXISTS refund_payouts (
  id SERIAL PRIMARY KEY,
  refund_case_id INTEGER NOT NULL REFERENCES refund_cases(id) ON DELETE CASCADE,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  branch VARCHAR(120) NOT NULL,
  amount NUMERIC(12, 2) NOT NULL CHECK (amount > 0),
  currency VARCHAR(10) NOT NULL DEFAULT 'USD',
  refund_method VARCHAR(30) NOT NULL,
  confirmation_reference VARCHAR(120) NOT NULL,
  evidence_note TEXT NULL,
  cash_drawer_id VARCHAR(80) NULL,
  operator_id VARCHAR(64) NOT NULL,
  operator_role VARCHAR(32) NOT NULL,
  operator_email VARCHAR(255) NULL,
  idempotency_key VARCHAR(120) NULL UNIQUE,
  completed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_refund_cases_branch_status
  ON refund_cases (branch, status, created_at DESC);
