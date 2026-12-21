-- Older storefront databases lack the pickup directory included in sushi_plain.sql.
-- Branches must be added by the store. Never publish sample addresses on upgrade.
CREATE TABLE IF NOT EXISTS public.locations (
  id SERIAL PRIMARY KEY,
  name VARCHAR(100) NOT NULL,
  address TEXT NOT NULL,
  google_map_url TEXT,
  status VARCHAR(20) DEFAULT 'Open',
  hours_mon_fri VARCHAR(50),
  hours_sat_sun VARCHAR(50)
);
