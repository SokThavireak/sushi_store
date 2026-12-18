# SUSHI-TG-001: Telegram Mini App Setup Guide

This document describes how to configure the Murakami Sushi Telegram Bot, persistent Menu Button, HTTPS Mini App URL, webhook, and database schema.

## 1. Environment Variables (Server-Only)

Set these variables in your server environment (never commit real secrets or expose `TELEGRAM_BOT_TOKEN` to the client):

```env
BASE_URL=https://your-https-domain.example
SESSION_SECRET=replace-with-a-strong-random-secret
DEMO_MODE=false
DATABASE_URL=postgresql://USER:PASSWORD@HOST:5432/DATABASE?sslmode=require

# Telegram Bot & Mini App
TELEGRAM_BOT_TOKEN=123456789:your_botfather_token
TELEGRAM_MINI_APP_URL=https://your-https-domain.example/tg
TELEGRAM_WEBHOOK_SECRET=replace-with-a-random-webhook-secret
TELEGRAM_INIT_DATA_MAX_AGE_SECONDS=86400

# ABA PayWay KHQR (required to enable online checkout in the Mini App)
ABA_MERCHANT_ID=your_aba_sandbox_merchant_id
ABA_API_KEY=your_aba_sandbox_api_key
ABA_BASE_URL=https://checkout-sandbox.payway.com.kh
```

## 2. Database Migrations

Apply both idempotent SQL migrations to PostgreSQL (also auto-ensured on startup in `config/db.js`):

1. `database/migrations/001_aba_payway_khqr.sql`
2. `database/migrations/002_telegram_mini_app.sql`

`002_telegram_mini_app.sql` adds `telegram_user_id`, `telegram_username`, and `telegram_display_name` to `users` with a partial unique index `idx_users_telegram_user_id_unique` on `telegram_user_id` so reopening the Mini App never creates duplicate customers.

## 3. Configure Bot Menu Button & Webhook

### Option A — Automated Script
With your environment variables loaded:

```bash
node scripts/setupTelegramBot.js
```

This calls:
- `setChatMenuButton` with `type: "web_app"`, `text: "Order Sushi"`, `url: TELEGRAM_MINI_APP_URL`
- `setWebhook` pointing to `${BASE_URL}/api/telegram/webhook` (including `secret_token` when `TELEGRAM_WEBHOOK_SECRET` is set)

### Option B — Manual BotFather & Bot API
1. Open `@BotFather` in Telegram, create or select your bot, and copy the token into `TELEGRAM_BOT_TOKEN`.
2. Configure the persistent menu button via BotFather (`/mybots` → select bot → **Bot Settings** → **Menu Button** → **Configure menu button**) with your HTTPS Mini App URL (`https://your-https-domain.example/tg`) and title `Order Sushi`.
3. Register the webhook for `/start` in private chats:

```bash
curl -X POST "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/setWebhook" \
  -H "Content-Type: application/json" \
  -d '{
    "url": "https://your-https-domain.example/api/telegram/webhook",
    "secret_token": "'"${TELEGRAM_WEBHOOK_SECRET}"'",
    "allowed_updates": ["message"]
  }'
```

## 4. Customer Flow

1. Customer sends `/start` to the bot in a private chat and receives an **Order Sushi** `web_app` button (or taps the persistent Menu Button).
2. Opening `/tg` validates Telegram `initData` (HMAC-SHA256 + `auth_date` age) on the server and maps the numeric Telegram user ID to a `role = 'user'` customer row.
3. Menu browsing and cart edits persist in PostgreSQL (`cart` table), surviving closing and reopening Telegram.
4. Checkout validates the open pickup location, item availability, quantities, and server-side prices, then reuses the reviewed ABA PayWay KHQR workflow (`createOrderFromCart` / `verifyOnlineOrderPayment`).
5. Same-phone payment opens the ABA Mobile deep link (`abapayDeeplink`), while the KHQR image supports scanning from a second device. Returning to Telegram recovers the original order and transaction without creating duplicates.
