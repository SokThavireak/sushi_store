-- SUSHI-OPS-004: Menu recipes (versioned), count-anchored stock ledger, and exact-once kitchen deductions

CREATE TABLE IF NOT EXISTS menu_recipes (
  id SERIAL PRIMARY KEY,
  product_id INTEGER NOT NULL UNIQUE REFERENCES products(id) ON DELETE CASCADE,
  current_version INTEGER NOT NULL DEFAULT 1,
  updated_by VARCHAR(64) NULL,
  updated_by_email VARCHAR(255) NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS menu_recipe_items (
  id SERIAL PRIMARY KEY,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  recipe_version INTEGER NOT NULL,
  stock_id INTEGER NOT NULL REFERENCES stocks(id) ON DELETE RESTRICT,
  quantity_per_portion NUMERIC(12, 4) NOT NULL CHECK (quantity_per_portion > 0),
  unit VARCHAR(50) NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (product_id, recipe_version, stock_id)
);

CREATE TABLE IF NOT EXISTS stock_ledger_entries (
  id SERIAL PRIMARY KEY,
  branch_name VARCHAR(120) NOT NULL,
  stock_id INTEGER NOT NULL REFERENCES stocks(id) ON DELETE RESTRICT,
  entry_type VARCHAR(30) NOT NULL,
  quantity_delta NUMERIC(12, 4) NOT NULL DEFAULT 0,
  counted_balance NUMERIC(12, 4) NULL,
  unit VARCHAR(50) NOT NULL,
  order_id INTEGER NULL REFERENCES orders(id) ON DELETE SET NULL,
  stock_request_id INTEGER NULL REFERENCES stock_requests(id) ON DELETE SET NULL,
  recipe_version INTEGER NULL,
  recipe_snapshot_json JSONB NULL,
  operator_id VARCHAR(64) NULL,
  operator_role VARCHAR(32) NULL,
  operator_email VARCHAR(255) NULL,
  note TEXT NULL,
  idempotency_key VARCHAR(160) NULL UNIQUE,
  recorded_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_stock_ledger_branch_stock_time
  ON stock_ledger_entries (branch_name, stock_id, recorded_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_stock_ledger_order
  ON stock_ledger_entries (order_id)
  WHERE order_id IS NOT NULL;
