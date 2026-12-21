-- F2 Rework (R2, R3, R6): Explicit financial classification and liability links for excess payments

ALTER TABLE payment_transactions
  ADD COLUMN IF NOT EXISTS classification VARCHAR(30) NOT NULL DEFAULT 'ORDER_PAYMENT',
  ADD COLUMN IF NOT EXISTS refund_case_id INTEGER NULL REFERENCES refund_cases(id) ON DELETE SET NULL;

ALTER TABLE refund_cases
  ADD COLUMN IF NOT EXISTS case_type VARCHAR(30) NOT NULL DEFAULT 'SALES_REFUND';

ALTER TABLE refund_payouts
  ADD COLUMN IF NOT EXISTS payout_type VARCHAR(30) NOT NULL DEFAULT 'SALES_REFUND';

CREATE INDEX IF NOT EXISTS idx_payment_transactions_classification
  ON payment_transactions (classification, status, verified_at);

CREATE INDEX IF NOT EXISTS idx_refund_cases_case_type
  ON refund_cases (case_type, branch, status);

CREATE INDEX IF NOT EXISTS idx_refund_payouts_payout_type
  ON refund_payouts (payout_type, branch, completed_at);
