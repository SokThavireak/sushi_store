-- F2 Rework (D-F2-1, D-F2-2, D-F2-3, D-F2-4):
-- Allow separate per-transaction EXCESS_PAYMENT liabilities alongside an order's SALES_REFUND case,
-- and allow multiple distinct APPROVED EXCESS_PAYMENT transactions on the same order while keeping
-- at most one PENDING and at most one APPROVED ORDER_PAYMENT transaction per order.
-- Safe to run multiple times (idempotent) on seeded databases.

-- 1. Link excess-payment refund cases to their source payment transaction
ALTER TABLE refund_cases
  ADD COLUMN IF NOT EXISTS source_payment_transaction_id INTEGER NULL REFERENCES payment_transactions(id) ON DELETE SET NULL;

-- Drop single-case-per-order constraint from migration 006 (idempotent)
ALTER TABLE refund_cases
  DROP CONSTRAINT IF EXISTS refund_cases_order_id_key;

-- Backfill source_payment_transaction_id for any existing EXCESS_PAYMENT rows
UPDATE refund_cases rc
SET source_payment_transaction_id = pt.id
FROM payment_transactions pt
WHERE rc.case_type = 'EXCESS_PAYMENT'
  AND rc.source_payment_transaction_id IS NULL
  AND (
    pt.refund_case_id = rc.id
    OR (pt.order_id = rc.order_id AND rc.original_tran_id IS NOT NULL AND pt.tran_id = rc.original_tran_id)
  );

-- Backfill payment_transactions.refund_case_id for any existing EXCESS_PAYMENT cases
UPDATE payment_transactions pt
SET refund_case_id = rc.id,
    classification = 'EXCESS_PAYMENT'
FROM refund_cases rc
WHERE rc.case_type = 'EXCESS_PAYMENT'
  AND pt.id = rc.source_payment_transaction_id
  AND (pt.refund_case_id IS NULL OR pt.classification <> 'EXCESS_PAYMENT');

-- Enforce at most ONE SALES_REFUND case per order
CREATE UNIQUE INDEX IF NOT EXISTS idx_refund_cases_unique_sales_refund_per_order
  ON refund_cases (order_id)
  WHERE case_type = 'SALES_REFUND';

-- Enforce at most ONE EXCESS_PAYMENT liability per provider transaction
CREATE UNIQUE INDEX IF NOT EXISTS idx_refund_cases_unique_excess_per_tran
  ON refund_cases (order_id, original_tran_id)
  WHERE case_type = 'EXCESS_PAYMENT' AND original_tran_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_refund_cases_unique_excess_per_tx_id
  ON refund_cases (source_payment_transaction_id)
  WHERE case_type = 'EXCESS_PAYMENT' AND source_payment_transaction_id IS NOT NULL;

-- 2. Replace migration 001 single-active-tx index so distinct late EXCESS_PAYMENT approvals can be persisted
DROP INDEX IF EXISTS idx_payment_tx_unique_active_order;

CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_tx_unique_pending_order
  ON payment_transactions (order_id)
  WHERE status = 'PENDING';

CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_tx_unique_order_payment_approved
  ON payment_transactions (order_id)
  WHERE status = 'APPROVED' AND classification = 'ORDER_PAYMENT';
