-- SUSHI-OPS-003: Branch-specific menu availability and pending-payment fulfillment conflicts

CREATE TABLE IF NOT EXISTS branch_menu_availability (
  id SERIAL PRIMARY KEY,
  branch_name VARCHAR(120) NOT NULL,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  is_available BOOLEAN NOT NULL DEFAULT TRUE,
  updated_by VARCHAR(64) NULL,
  updated_by_role VARCHAR(32) NULL,
  updated_by_email VARCHAR(255) NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (branch_name, product_id)
);

CREATE INDEX IF NOT EXISTS idx_branch_menu_availability_branch
  ON branch_menu_availability (branch_name, is_available);

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS fulfillment_conflict BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS fulfillment_conflict_reason TEXT NULL;
