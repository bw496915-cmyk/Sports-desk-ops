/**
 * @file lib/telegram_secret_names.ts
 * @description Canonical UTI/reverse-DNS identifiers for the Telegram secrets.
 *
 * Environment variables cannot contain dots or hyphens, so the shell-facing
 * names stay `TELEGRAM_*`; the keychain and 1Password identifiers use this
 * namespace. Legacy keychain names are still read for migration.
 */

export const TELEGRAM_KEYCHAIN_NAMESPACE = "com.bookdeskops.telegram" as const;

export const TELEGRAM_KEYCHAIN_NAMES = {
  botToken: `${TELEGRAM_KEYCHAIN_NAMESPACE}.bot-token`,
  chatId: `${TELEGRAM_KEYCHAIN_NAMESPACE}.chat-id`,
  webhookSecret: `${TELEGRAM_KEYCHAIN_NAMESPACE}.webhook-secret`,
  webhookUrl: `${TELEGRAM_KEYCHAIN_NAMESPACE}.webhook-url`,
  miniappUrl: `${TELEGRAM_KEYCHAIN_NAMESPACE}.miniapp-url`,
} as const;

export const TELEGRAM_ENV_NAMES = {
  botToken: "TELEGRAM_BOT_TOKEN",
  chatId: "TELEGRAM_CHAT_ID",
  webhookSecret: "TELEGRAM_WEBHOOK_SECRET",
  webhookUrl: "TELEGRAM_WEBHOOK_URL",
  miniappUrl: "TELEGRAM_MINIAPP_URL",
} as const;

/** Pre-UTI keychain services; read-only fallbacks. */
export const TELEGRAM_LEGACY_KEYCHAIN_SERVICES = [
  "bookdeskops.desk",
  "sportsdesk-ops",
  "4c-odds-integration",
] as const;
