/**
 * Single source of truth for Telegram Keychain service lookup order.
 * Resolution sites still prefer env; this list is only the fallback order.
 * Do not duplicate these literals — import from here.
 */
export const TELEGRAM_KEYCHAIN_SERVICES = [
  "com.bookdeskops.desk",
  "sportsdesk-ops",
  "4c-odds-integration",
] as const;
