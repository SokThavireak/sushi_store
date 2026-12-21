-- Legacy storefronts used total_amount. Keep the existing totals and constraints.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = 'orders' AND column_name = 'total_amount')
     AND NOT EXISTS (SELECT 1 FROM information_schema.columns
                     WHERE table_schema = 'public' AND table_name = 'orders' AND column_name = 'total_price') THEN
    ALTER TABLE public.orders RENAME COLUMN total_amount TO total_price;
  END IF;
END $$;

ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS pickup_location VARCHAR(255);
