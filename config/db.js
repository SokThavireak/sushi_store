import { Pool } from "pg";
import env from "dotenv";
import { createMockPool } from "./mockDb.js";

env.config();

const isProduction = process.env.NODE_ENV === "production";
const isRemoteHost = process.env.DB_HOST && process.env.DB_HOST !== "localhost" && process.env.DB_HOST !== "127.0.0.1";
const isDemoMode = process.env.DEMO_MODE === "true";

let pool;

if (isDemoMode) {
  console.log("🍱 DEMO_MODE=true: Running with built-in in-memory database & mock data.");
  pool = createMockPool();
} else {
  const connectionConfig = process.env.DATABASE_URL
    ? {
      connectionString: process.env.DATABASE_URL.replace(/^jdbc:/, ""),
      ssl: { rejectUnauthorized: false },
    }
    : {
      user: process.env.DB_USER,
      host: process.env.DB_HOST,
      database: process.env.DB_DATABASE || process.env.DB_NAME,
      password: process.env.DB_PASSWORD,
      port: process.env.DB_PORT,
      ssl: (isProduction || isRemoteHost) ? { rejectUnauthorized: false } : false,
    };

  const realPool = new Pool(connectionConfig);
  let mockPool = null;
  let useMock = false;

  realPool
    .connect()
    .then(async (client) => {
      console.log("✅ Database connected successfully");
      try {
        await client.query(`
          CREATE TABLE IF NOT EXISTS audit_logs (
            id SERIAL PRIMARY KEY,
            user_id VARCHAR(255),
            role VARCHAR(50),
            action VARCHAR(100),
            target_type VARCHAR(100),
            target_id VARCHAR(100),
            details TEXT,
            ip VARCHAR(100),
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
          )
        `);
        await client.query(`
          ALTER TABLE orders
            ADD COLUMN IF NOT EXISTS order_channel VARCHAR(20) NOT NULL DEFAULT 'counter',
            ADD COLUMN IF NOT EXISTS payment_status VARCHAR(30) NOT NULL DEFAULT 'UNPAID',
            ADD COLUMN IF NOT EXISTS currency VARCHAR(10) NOT NULL DEFAULT 'USD',
            ADD COLUMN IF NOT EXISTS paid_at TIMESTAMP NULL,
            ADD COLUMN IF NOT EXISTS released_to_kitchen_at TIMESTAMP NULL,
            ADD COLUMN IF NOT EXISTS checkout_fingerprint VARCHAR(128) NULL
        `);
        await client.query(`
          CREATE TABLE IF NOT EXISTS payment_transactions (
            id SERIAL PRIMARY KEY,
            order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
            provider VARCHAR(30) NOT NULL DEFAULT 'ABA_PAYWAY',
            payment_option VARCHAR(30) NOT NULL DEFAULT 'abapay_khqr',
            tran_id VARCHAR(40) NOT NULL UNIQUE,
            merchant_id VARCHAR(64) NOT NULL,
            amount NUMERIC(12, 2) NOT NULL,
            currency VARCHAR(10) NOT NULL DEFAULT 'USD',
            status VARCHAR(30) NOT NULL DEFAULT 'PENDING',
            provider_status_code VARCHAR(32) NULL,
            provider_payment_status VARCHAR(64) NULL,
            apv VARCHAR(64) NULL,
            qr_string TEXT NULL,
            qr_image TEXT NULL,
            abapay_deeplink TEXT NULL,
            app_store TEXT NULL,
            play_store TEXT NULL,
            expires_at TIMESTAMP NULL,
            last_checked_at TIMESTAMP NULL,
            verified_at TIMESTAMP NULL,
            raw_provider_status JSONB NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
          )
        `);
        await client.query(`
          CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_tx_unique_active_order
            ON payment_transactions (order_id)
            WHERE status IN ('PENDING', 'APPROVED')
        `);
        await client.query(`
          CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_unique_active_online_fingerprint
            ON orders (user_id, checkout_fingerprint)
            WHERE order_channel = 'online' AND payment_status = 'PENDING' AND checkout_fingerprint IS NOT NULL
        `);
        await client.query(`
          ALTER TABLE users
            ADD COLUMN IF NOT EXISTS telegram_user_id BIGINT NULL,
            ADD COLUMN IF NOT EXISTS telegram_username VARCHAR(100) NULL,
            ADD COLUMN IF NOT EXISTS telegram_display_name VARCHAR(200) NULL
        `);
        await client.query(`
          CREATE UNIQUE INDEX IF NOT EXISTS idx_users_telegram_user_id_unique
            ON users (telegram_user_id)
            WHERE telegram_user_id IS NOT NULL
        `);
        await client.query(`
          ALTER TABLE orders
            ADD COLUMN IF NOT EXISTS fulfillment_type VARCHAR(20) NOT NULL DEFAULT 'pickup',
            ADD COLUMN IF NOT EXISTS delivery_location TEXT NULL,
            ADD COLUMN IF NOT EXISTS customer_phone VARCHAR(40) NULL,
            ADD COLUMN IF NOT EXISTS requested_time TIMESTAMP NULL,
            ADD COLUMN IF NOT EXISTS requested_time_local VARCHAR(40) NULL,
            ADD COLUMN IF NOT EXISTS requires_cashier_confirmation BOOLEAN NOT NULL DEFAULT FALSE,
            ADD COLUMN IF NOT EXISTS confirmed_at TIMESTAMP NULL,
            ADD COLUMN IF NOT EXISTS confirmed_by VARCHAR(64) NULL
        `);
        await client.query(`
          ALTER TABLE users
            ADD COLUMN IF NOT EXISTS phone VARCHAR(40) NULL,
            ADD COLUMN IF NOT EXISTS telegram_chat_id BIGINT NULL,
            ADD COLUMN IF NOT EXISTS telegram_link_token VARCHAR(128) NULL,
            ADD COLUMN IF NOT EXISTS telegram_link_expires_at TIMESTAMP NULL
        `);
        await client.query(`
          CREATE TABLE IF NOT EXISTS telegram_notifications (
            id SERIAL PRIMARY KEY,
            order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            telegram_chat_id BIGINT NULL,
            notification_type VARCHAR(40) NOT NULL,
            payload_text TEXT NOT NULL,
            status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
            attempts INTEGER NOT NULL DEFAULT 0,
            last_error TEXT NULL,
            next_retry_at TIMESTAMP NULL,
            sent_at TIMESTAMP NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            UNIQUE (order_id, notification_type)
          )
        `);
        await client.query(`
          ALTER TABLE orders
            ADD COLUMN IF NOT EXISTS preparation_notes TEXT NULL
        `);
        await client.query(`
          CREATE TABLE IF NOT EXISTS chef_tickets (
            id SERIAL PRIMARY KEY,
            order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
            ticket_number VARCHAR(40) NOT NULL UNIQUE,
            branch VARCHAR(120) NOT NULL,
            table_number VARCHAR(40) NOT NULL,
            items_json JSONB NOT NULL,
            preparation_notes TEXT NULL,
            issued_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
          )
        `);
        await client.query(`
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
          )
        `);
        await client.query(`
          CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_unique_counter_fingerprint
            ON orders (user_id, checkout_fingerprint)
            WHERE order_channel = 'counter' AND checkout_fingerprint IS NOT NULL
        `);
        await client.query(`
          ALTER TABLE stocks
            ADD COLUMN IF NOT EXISTS low_stock_threshold NUMERIC(12, 3) NULL
        `);
        await client.query(`
          ALTER TABLE daily_inventory_items
            ALTER COLUMN quantity TYPE NUMERIC(12, 3) USING quantity::NUMERIC(12, 3)
        `);
        await client.query(`
          ALTER TABLE stocks
            ALTER COLUMN quantity TYPE NUMERIC(12, 3) USING quantity::NUMERIC(12, 3)
        `);
        await client.query(`
          ALTER TABLE stock_request_items
            ALTER COLUMN quantity TYPE NUMERIC(12, 3) USING quantity::NUMERIC(12, 3)
        `);
        await client.query(`
          UPDATE stocks
          SET low_stock_threshold = 10
          WHERE LOWER(TRIM(name)) LIKE '%oil%'
            AND LOWER(TRIM(COALESCE(unit, ''))) IN ('liter', 'litre', 'l', 'liters', 'litres')
            AND low_stock_threshold IS NULL
        `);
        await client.query(`
          ALTER TABLE orders
            ADD COLUMN IF NOT EXISTS cancelled_by VARCHAR(64) NULL,
            ADD COLUMN IF NOT EXISTS cancelled_by_role VARCHAR(32) NULL,
            ADD COLUMN IF NOT EXISTS cancelled_by_email VARCHAR(255) NULL,
            ADD COLUMN IF NOT EXISTS cancellation_reason TEXT NULL,
            ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMP NULL
        `);
        await client.query(`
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
          )
        `);
        await client.query(`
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
          )
        `);
        await client.query(`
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
          )
        `);
        await client.query(`
          ALTER TABLE orders
            ADD COLUMN IF NOT EXISTS fulfillment_conflict BOOLEAN NOT NULL DEFAULT FALSE,
            ADD COLUMN IF NOT EXISTS fulfillment_conflict_reason TEXT NULL
        `);
        await client.query(`
          CREATE TABLE IF NOT EXISTS menu_recipes (
            id SERIAL PRIMARY KEY,
            product_id INTEGER NOT NULL UNIQUE REFERENCES products(id) ON DELETE CASCADE,
            current_version INTEGER NOT NULL DEFAULT 1,
            updated_by VARCHAR(64) NULL,
            updated_by_email VARCHAR(255) NULL,
            updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
          )
        `);
        await client.query(`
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
          )
        `);
        await client.query(`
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
          )
        `);
        await client.query(`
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
          )
        `);
        await client.query(`
          CREATE UNIQUE INDEX IF NOT EXISTS idx_cashier_shifts_one_open_per_drawer
            ON cashier_shifts (branch_name, drawer_id)
            WHERE status = 'OPEN'
        `);
        await client.query(`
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
          )
        `);
        await client.query(`
          ALTER TABLE customer_receipts
            ADD COLUMN IF NOT EXISTS shift_id INTEGER NULL REFERENCES cashier_shifts(id),
            ADD COLUMN IF NOT EXISTS cash_drawer_id VARCHAR(80) NULL
        `);
        await client.query(`
          ALTER TABLE refund_payouts
            ADD COLUMN IF NOT EXISTS shift_id INTEGER NULL REFERENCES cashier_shifts(id)
        `);
      } catch (tableErr) {
        // Suppress error if table exists or insufficient permissions
      }
      client.release();
    })
    .catch((err) => {
      console.warn("⚠️ PostgreSQL connection failed:", err.message);
      console.log("🍱 Switching to DEMO MODE (In-Memory Database & Seed Data)");
      useMock = true;
      if (!mockPool) mockPool = createMockPool();
    });

  pool = new Proxy(realPool, {
    get(target, prop) {
      if (prop === "isMock") return useMock;
      if (useMock) {
        if (!mockPool) mockPool = createMockPool();
        if (typeof mockPool[prop] === "function") {
          return mockPool[prop].bind(mockPool);
        }
        return mockPool[prop];
      }
      return target[prop];
    },
  });
}

export default pool;