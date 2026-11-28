import { describe, expect, test } from "bun:test";
import {
  readTelegramKeychainSecret,
  resolveTelegramCredentials,
  TELEGRAM_KEYCHAIN_SERVICES,
} from "../lib/telegram_credentials.ts";
import { CANONICAL_SECRETS_SERVICE } from "../lib/secrets.ts";
import { SECRET_MANIFEST } from "../lib/secret_manifest.ts";
import {
  TELEGRAM_ENV_NAMES,
  TELEGRAM_KEYCHAIN_NAMES,
  TELEGRAM_LEGACY_KEYCHAIN_SERVICES,
} from "../lib/telegram_secret_names.ts";

/** A keychain that answers "not stored here" for every lookup. */
const emptyKeychain = { get: async () => null };

/** A keychain backed by `service/name` fixture entries. */
function keychainWith(entries: Record<string, string>) {
  const values = new Map(Object.entries(entries));
  return {
    get: async ({ service, name }: { service: string; name: string }) =>
      values.get(`${service}/${name}`) ?? null,
  };
}

describe("telegram secret identifiers", () => {
  test("manifest maps every Telegram env name to its UTI keychain name", () => {
    for (const key of Object.keys(TELEGRAM_ENV_NAMES) as Array<
      keyof typeof TELEGRAM_ENV_NAMES
    >) {
      const entry = SECRET_MANIFEST.find(
        (secret) => secret.envName === TELEGRAM_ENV_NAMES[key],
      );
      expect(entry?.keychainName).toBe(TELEGRAM_KEYCHAIN_NAMES[key]);
    }
  });

  test("canonical names are reverse-DNS and keep a legacy service fallback", () => {
    expect(TELEGRAM_KEYCHAIN_NAMES.botToken).toBe(
      "com.bookdeskops.telegram.bot-token",
    );
    expect(TELEGRAM_KEYCHAIN_NAMES.chatId).toBe(
      "com.bookdeskops.telegram.chat-id",
    );
    expect(TELEGRAM_KEYCHAIN_SERVICES[0]).toBe("com.bookdeskops.sportsdesk");
    expect(TELEGRAM_KEYCHAIN_SERVICES).toEqual(
      expect.arrayContaining([...TELEGRAM_LEGACY_KEYCHAIN_SERVICES]),
    );
  });

  test("fully configured environment wins", async () => {
    expect(
      await resolveTelegramCredentials({
        TELEGRAM_BOT_TOKEN: "bot-token",
        TELEGRAM_CHAT_ID: "chat-id",
      }),
    ).toEqual({
      botToken: "bot-token",
      chatId: "chat-id",
      source: "env",
    });
  });

  test("placeholder values are treated as absent", async () => {
    const resolved = await resolveTelegramCredentials(
      { TELEGRAM_BOT_TOKEN: "CHANGEME", TELEGRAM_CHAT_ID: "CHANGEME" },
      emptyKeychain,
    );
    // Junk in the environment is never accepted as a credential.
    expect(resolved.botToken).toBe("");
    expect(resolved.chatId).toBe("");
    expect(resolved.source).toBe("none");
  });

  test("canonical UTI name on the canonical service wins", async () => {
    const resolved = await resolveTelegramCredentials(
      {},
      keychainWith({
        [`${CANONICAL_SECRETS_SERVICE}/${TELEGRAM_KEYCHAIN_NAMES.botToken}`]:
          "uti-bot",
        [`${CANONICAL_SECRETS_SERVICE}/${TELEGRAM_KEYCHAIN_NAMES.chatId}`]:
          "uti-chat",
        [`${TELEGRAM_LEGACY_KEYCHAIN_SERVICES[0]}/TELEGRAM_BOT_TOKEN`]:
          "legacy-bot",
      }),
    );
    expect(resolved).toEqual({
      botToken: "uti-bot",
      chatId: "uti-chat",
      source: "keychain",
    });
  });

  test("readTelegramKeychainSecret reads the UTI name without consulting env", async () => {
    const value = await readTelegramKeychainSecret(
      TELEGRAM_ENV_NAMES.botToken,
      keychainWith({
        [`${CANONICAL_SECRETS_SERVICE}/${TELEGRAM_KEYCHAIN_NAMES.botToken}`]:
          "uti-bot",
      }),
    );
    expect(value).toBe("uti-bot");
  });

  test("legacy service and name still resolve during migration", async () => {
    const resolved = await resolveTelegramCredentials(
      {},
      keychainWith({
        [`${TELEGRAM_LEGACY_KEYCHAIN_SERVICES[1]}/TELEGRAM_BOT_TOKEN`]:
          "legacy-bot",
        [`${TELEGRAM_LEGACY_KEYCHAIN_SERVICES[1]}/TELEGRAM_CHAT_ID`]:
          "legacy-chat",
      }),
    );
    expect(resolved).toEqual({
      botToken: "legacy-bot",
      chatId: "legacy-chat",
      source: "keychain",
    });
  });
});
