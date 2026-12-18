-- SUSHI-TG-001: Telegram Mini App customer identity mapping
-- Safe to run multiple times (idempotent).
-- Maps verified numeric Telegram user IDs to customer accounts with a unique constraint.
-- Usernames and display names are informational only and must NEVER be used for auth or linking.

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS telegram_user_id BIGINT NULL,
  ADD COLUMN IF NOT EXISTS telegram_username VARCHAR(100) NULL,
  ADD COLUMN IF NOT EXISTS telegram_display_name VARCHAR(200) NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_telegram_user_id_unique
  ON users (telegram_user_id)
  WHERE telegram_user_id IS NOT NULL;
