/**
 * @file lib/telegram_credentials.ts
 * @description Single credential resolver for Telegram: env first, then the
 * canonical UTI keychain names, then the legacy names/services.
 */

import { SECRET_MANIFEST } from "./secret_manifest.ts";
import {
  CANONICAL_SECRETS_SERVICE,
  getSecretBounded,
  KeychainTimeoutError,
  type SecretsProvider,
} from "./secrets.ts";
import {
  TELEGRAM_ENV_NAMES,
  TELEGRAM_LEGACY_KEYCHAIN_SERVICES,
} from "./telegram_secret_names.ts";

/** Canonical service first; legacy services remain readable during migration. */
export const TELEGRAM_KEYCHAIN_SERVICES = [
  CANONICAL_SECRETS_SERVICE,
  ...TELEGRAM_LEGACY_KEYCHAIN_SERVICES,
] as const;

const UNCONFIGURED_VALUES: ReadonlySet<string> = new Set([
  "SET_BEFORE_PRODUCTION",
  "CHANGEME",
  "TODO",
]);

function cleanCredential(value: string | undefined): string {
  const trimmed = (value ?? "").trim();
  return UNCONFIGURED_VALUES.has(trimmed) ? "" : trimmed;
}

function manifestKeychainName(envName: string): string {
  const entry = SECRET_MANIFEST.find((secret) => secret.envName === envName);
  return entry?.keychainName ?? envName;
}

/** Canonical name first, then the legacy `TELEGRAM_*` keychain name. */
export function telegramKeychainNames(envName: string): readonly string[] {
  const canonical = manifestKeychainName(envName);
  return [...new Set([canonical, envName])];
}

async function keychainSecret(
  envName: string,
  provider: SecretsProvider,
): Promise<string> {
  const names = telegramKeychainNames(envName);
  for (const service of TELEGRAM_KEYCHAIN_SERVICES) {
    for (const name of names) {
      try {
        const raw = await getSecretBounded(provider, { service, name });
        const cleaned = cleanCredential(raw ?? undefined);
        if (cleaned !== "") return cleaned;
      } catch (err) {
        // A missing/locked/timed-out keychain entry is "not configured here",
        // not a crash at the CLI edge.
        if (err instanceof KeychainTimeoutError) return "";
      }
    }
  }
  return "";
}

/**
 * Read one Telegram secret from the keychain (the environment is not
 * consulted): canonical UTI name on the canonical service first, then the
 * legacy names/services. Empty means "not stored here".
 */
export async function readTelegramKeychainSecret(
  envName: string,
  provider: SecretsProvider = Bun.secrets,
): Promise<string> {
  return keychainSecret(envName, provider);
}

/**
 * Environment first (fully configured env wins without touching the keychain),
 * then the canonical UTI names on the canonical service, then the legacy
 * names/services. `source` names where the values actually came from;
 * `"none"` means at least one of the pair is still missing. The provider is
 * injectable so tests never depend on the machine keychain.
 */
export async function resolveTelegramCredentials(
  env: Readonly<Record<string, string | undefined>> = Bun.env,
  provider: SecretsProvider = Bun.secrets,
): Promise<{
  botToken: string;
  chatId: string;
  source: "env" | "keychain" | "none";
}> {
  let botToken = cleanCredential(env[TELEGRAM_ENV_NAMES.botToken]);
  let chatId = cleanCredential(env[TELEGRAM_ENV_NAMES.chatId]);
  if (botToken !== "" && chatId !== "") {
    return { botToken, chatId, source: "env" };
  }
  let usedKeychain = false;
  if (botToken === "") {
    botToken = await keychainSecret(TELEGRAM_ENV_NAMES.botToken, provider);
    usedKeychain = botToken !== "";
  }
  if (chatId === "") {
    chatId = await keychainSecret(TELEGRAM_ENV_NAMES.chatId, provider);
    usedKeychain = usedKeychain || chatId !== "";
  }
  if (botToken === "" || chatId === "") {
    return { botToken, chatId, source: "none" };
  }
  return { botToken, chatId, source: usedKeychain ? "keychain" : "env" };
}
