-- SUSHI-STOCK-001: Configurable low-stock thresholds and decimal stock quantities

ALTER TABLE stocks
  ADD COLUMN IF NOT EXISTS low_stock_threshold NUMERIC(12, 3) NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'stocks_low_stock_threshold_non_negative'
  ) THEN
    ALTER TABLE stocks
      ADD CONSTRAINT stocks_low_stock_threshold_non_negative
      CHECK (low_stock_threshold IS NULL OR low_stock_threshold >= 0);
  END IF;
END $$;

-- Support decimal quantities (e.g. 9.5 L) in Daily Stock counts, master stock, and stock requests
ALTER TABLE daily_inventory_items
  ALTER COLUMN quantity TYPE NUMERIC(12, 3) USING quantity::NUMERIC(12, 3);

ALTER TABLE stocks
  ALTER COLUMN quantity TYPE NUMERIC(12, 3) USING quantity::NUMERIC(12, 3);

ALTER TABLE stock_request_items
  ALTER COLUMN quantity TYPE NUMERIC(12, 3) USING quantity::NUMERIC(12, 3);

-- Configure Olive Oil (unit: liter) low-stock threshold at 10 L when not yet set
UPDATE stocks
SET low_stock_threshold = 10
WHERE LOWER(TRIM(name)) LIKE '%oil%'
  AND LOWER(TRIM(COALESCE(unit, ''))) IN ('liter', 'litre', 'l', 'liters', 'litres')
  AND low_stock_threshold IS NULL;
