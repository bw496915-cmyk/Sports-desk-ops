#!/usr/bin/env bun
/**
 * @file scripts/seed_telegram_op.ts
 * @description Create or update the `com.bookdeskops.telegram` 1Password item
 * from the canonical keychain entries.
 *
 *   bun run secrets:telegram:op --dry-run
 *   bun run secrets:telegram:op --vault SportsDesk
 *   bun run secrets:telegram:op --vault SportsDesk --favorite
 *
 * Secret values travel in a chmod 0600 template file, never in argv, and the
 * output names the item and fields but never the values. Requires an
 * `OP_SERVICE_ACCOUNT_TOKEN` with write access to the target vault.
 */

import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

import {
  fillItemTemplate,
  parseItemTemplate,
  redactSecrets,
  withNonEmptyFields,
} from "../lib/onepassword_item_template.ts";
import { readTelegramKeychainSecret } from "../lib/telegram_credentials.ts";
import { UsageError } from "../lib/usage_error.ts";

const TEMPLATE_PATH = join(
  import.meta.dir,
  "..",
  "infra",
  "onepassword",
  "com.bookdeskops.telegram.template.json",
);
const DEFAULT_VAULT = "SportsDesk";
const REQUIRED_FIELDS = ["bot-token", "chat-id"] as const;

/** Field id -> env name; the resolver owns the keychain name mapping. */
const FIELD_ENV_NAMES: Readonly<Record<string, string>> = {
  "bot-token": "TELEGRAM_BOT_TOKEN",
  "chat-id": "TELEGRAM_CHAT_ID",
  "webhook-secret": "TELEGRAM_WEBHOOK_SECRET",
  "webhook-url": "TELEGRAM_WEBHOOK_URL",
  "miniapp-url": "TELEGRAM_MINIAPP_URL",
};

const USAGE = `usage:
  seed_telegram_op.ts [--vault <name>] [--favorite] [--dry-run]

Reads the five Telegram secrets from the canonical keychain entries
(com.bookdeskops.telegram.*) and creates or updates the 1Password item.
Default vault: ${DEFAULT_VAULT}.`;

interface OpResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function runOp(op: string, args: readonly string[]): Promise<OpResult> {
  const proc = Bun.spawn([op, ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, rawStderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  // `op` prints the non-standard config path on stderr even on success.
  const stderr = rawStderr
    .split("\n")
    .filter(
      (line) =>
        !line.startsWith("Using configuration at non-standard location"),
    )
    .join("\n")
    .trim();
  return { stdout, stderr, exitCode };
}

function itemIdFromJson(text: string): string {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("op item get returned invalid JSON");
  }
  if (!isRecord(value) || typeof value.id !== "string" || value.id === "") {
    throw new Error("op item get returned no item id");
  }
  return value.id;
}

function isMissingItem(stderr: string): boolean {
  return /isn't an item|is not an item|not found|no item|does not exist/i.test(
    stderr,
  );
}

async function main(argv: readonly string[]): Promise<number> {
  let values: {
    readonly vault?: string;
    readonly favorite?: boolean;
    readonly "dry-run"?: boolean;
  };
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: {
        vault: { type: "string", default: DEFAULT_VAULT },
        favorite: { type: "boolean", default: false },
        "dry-run": { type: "boolean", default: false },
      },
      strict: true,
    }));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`seed_telegram_op: ${message}\n${USAGE}`);
    return 2;
  }
  const vault = values.vault ?? DEFAULT_VAULT;

  const secretValues: Record<string, string> = {};
  for (const [id, envName] of Object.entries(FIELD_ENV_NAMES)) {
    const value = await readTelegramKeychainSecret(envName);
    if (value !== "") secretValues[id] = value;
  }
  const missing = REQUIRED_FIELDS.filter(
    (id) => secretValues[id] === undefined,
  );
  if (missing.length > 0) {
    throw new UsageError(
      `missing keychain value(s): ${missing.join(", ")}; store them with "bun run secrets:env set <NAME>"`,
    );
  }

  const template = withNonEmptyFields(
    fillItemTemplate(
      parseItemTemplate(await Bun.file(TEMPLATE_PATH).json()),
      secretValues,
    ),
  );
  const secrets = Object.values(secretValues);
  const fieldNames = template.fields.map((field) => field.id);

  if (values["dry-run"] === true) {
    console.log(
      `would write ${template.title} to ${vault} (${fieldNames.length} fields: ${fieldNames.join(", ")})`,
    );
    return 0;
  }

  const op = Bun.which("op");
  if (op === null) {
    throw new Error("op not found on PATH");
  }

  const directory = await mkdtemp(join(tmpdir(), "bookdeskops-op-"));
  try {
    const templatePath = join(directory, "item.json");
    await writeFile(templatePath, JSON.stringify(template), { mode: 0o600 });
    await chmod(templatePath, 0o600);

    const existing = await runOp(op, [
      "item",
      "get",
      template.title,
      "--vault",
      vault,
      "--format=json",
    ]);
    let itemId: string | null = null;
    if (existing.exitCode === 0) {
      itemId = itemIdFromJson(existing.stdout);
    } else if (!isMissingItem(existing.stderr)) {
      throw new Error(
        `op item get failed: ${redactSecrets(existing.stderr.trim(), secrets)}`,
      );
    }

    if (itemId === null) {
      const args = [
        "item",
        "create",
        "--vault",
        vault,
        `--template=${templatePath}`,
      ];
      if (values.favorite === true) args.push("--favorite");
      const created = await runOp(op, args);
      if (created.exitCode !== 0) {
        throw new Error(
          `op item create failed: ${redactSecrets(created.stderr.trim(), secrets)}`,
        );
      }
      console.log(
        `created ${template.title} in ${vault} (${fieldNames.length} fields)`,
      );
    } else {
      const updated = await runOp(op, [
        "item",
        "edit",
        itemId,
        "--vault",
        vault,
        `--template=${templatePath}`,
      ]);
      if (updated.exitCode !== 0) {
        throw new Error(
          `op item edit failed: ${redactSecrets(updated.stderr.trim(), secrets)}`,
        );
      }
      console.log(
        `updated ${template.title} in ${vault} (${fieldNames.length} fields)`,
      );
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  return 0;
}

if (import.meta.main) {
  try {
    process.exitCode = await main(Bun.argv.slice(2));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`seed_telegram_op: ${message}`);
    process.exitCode = error instanceof UsageError ? 2 : 1;
  }
}
