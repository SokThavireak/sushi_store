import dotenv from "dotenv";
import {
  configureTelegramBotMenuButton,
  configureTelegramWebhook,
  getTelegramConfig,
} from "../services/telegramService.js";

dotenv.config();

async function main() {
  const cfg = getTelegramConfig(process.env);
  if (!cfg.isConfigured) {
    console.error("Missing TELEGRAM_BOT_TOKEN in environment.");
    process.exit(1);
  }
  if (!cfg.hasHttpsMiniAppUrl) {
    console.error("TELEGRAM_MINI_APP_URL must be an https:// URL (e.g. https://your-domain.com/tg).");
    process.exit(1);
  }

  console.log(`Configuring Telegram Bot Menu Button -> ${cfg.miniAppUrl}`);
  await configureTelegramBotMenuButton({ env: process.env });
  console.log("Menu button set to 'Order Sushi'.");

  const baseUrl = String(process.env.BASE_URL || "").trim().replace(/\/+$/, "");
  if (/^https:\/\//i.test(baseUrl)) {
    const webhookUrl = `${baseUrl}/api/telegram/webhook`;
    console.log(`Configuring Telegram Webhook -> ${webhookUrl}`);
    await configureTelegramWebhook({ webhookUrl, env: process.env });
    console.log("Webhook configured.");
  } else {
    console.log("Skipping setWebhook because BASE_URL is not https://.");
  }
}

main().catch((err) => {
  console.error("Telegram setup failed:", err.message);
  process.exit(1);
});
