#!/usr/bin/env bun
/**
 * @file scripts/customer_lookup.ts
 * @description Index the customer records we already have and look them up.
 *
 *   bun run customers index
 *   bun run customers list --source artifact
 *   bun run customers find RF2003
 *   bun run customers search FAKE
 *   bun run customers find RF2003 --env      # print F402_CUSTOMER_ID=... for a probe
 *
 * Sources are demo cohorts, not live portal data, unless a capture or harvest kept a real id.
 * `--env` prints the export line, but a demo id is rejected by the live report endpoints.
 */

import {
  flagValue,
  hasFlag,
  parseCliArgs,
  printHelp,
  wantsHelp,
} from "../lib/cli_args.ts";
import {
  type CustomerRecord,
  type CustomerSource,
  CUSTOMER_SOURCES,
  MAX_CUSTOMER_LIMIT,
  countBySource,
  customerStats,
  ensureCustomerSchema,
  findCustomer,
  isCustomerSource,
  listCustomers,
  openCustomerIndex,
  searchCustomers,
  upsertCustomers,
} from "../lib/customer_index.ts";
import {
  liveWagerCustomerId,
  liveWagerRows,
} from "../lib/customer_source_rows.ts";
import { createDod6V54LifetimeReader } from "../lib/dod6_v54_lifetime_reader.ts";

const HELP = `
customers — index and look up customer records

Usage:
  bun run customers index            Load known sources into the index
  bun run customers list             List indexed customers
  bun run customers find <id>        Exact lookup
  bun run customers search <text>    Substring match on id, agent or name
  bun run customers stats            Index coverage by source and distinct ids

Options:
  --db <path>        SQLite file (default: scratch/customers.sqlite)
  --source <name>    artifact | demo-book | fixture | capture | live
  --limit <n>        Max rows (default 20, max ${MAX_CUSTOMER_LIMIT})
  --agent <name>     Case-insensitive agent substring filter for list/search/find
  --json             Machine-readable output
  --env              Print F402_CUSTOMER_ID=<id> for the first match
  -h, --help         This text

Examples:
  bun run customers index
  bun run customers list --source artifact --limit 5
  bun run customers find BGD101 --env
  bun run customers search BIGDAD
  bun run customers list --agent BIGDAD --limit 5
  bun run customers stats --json

Sources are demo cohorts (artifact/demo-book) or synthetic fixtures. None are live portal ids; the
report endpoints answer "Invalid CustomerID" for them. A capture/live source appears only when a
capture or harvest keeps a real id. find/search text is matched literally (% and _ are not
wildcards), and a find/search with no match exits 1 in text mode.
`.trim();

const VALUE_FLAGS = ["--db", "--source", "--limit", "--agent"] as const;
const parsed = parseCliArgs(process.argv.slice(2), { valueFlags: VALUE_FLAGS });
if (wantsHelp(parsed)) {
  printHelp(HELP);
  process.exit(0);
}

// --- Boundary validation: every rejection happens before the index is opened. ---
function fail(message: string): never {
  console.error(`customers: ${message}`);
  process.exit(2);
}

const COMMANDS = ["index", "list", "find", "search", "stats"] as const;
type Command = (typeof COMMANDS)[number];
const MAX_NEEDLE_LENGTH = 256;
const MAX_AGENT_LENGTH = 128;

for (const flag of VALUE_FLAGS) {
  if (parsed.switches.has(flag)) fail(`${flag} needs a value.`);
}
const KNOWN_FLAGS = new Set<string>([
  ...VALUE_FLAGS,
  "--json",
  "--env",
  "--help",
  "-h",
]);
for (const flag of [...parsed.values.keys(), ...parsed.switches]) {
  if (!KNOWN_FLAGS.has(flag))
    fail(`unknown option "${flag}". Run "bun run customers --help".`);
}

const commandRaw = parsed.positionals[0] ?? "list";
if (!(COMMANDS as readonly string[]).includes(commandRaw))
  fail(
    `unknown command "${commandRaw}" (${COMMANDS.join("|")}).\n  bun run customers index`,
  );
const command: Command = commandRaw as Command;

const needle = (parsed.positionals[1] ?? "").trim();
if (command === "find" || command === "search") {
  if (needle === "")
    fail(`${command} needs a value.\n  bun run customers ${command} BGD101`);
  if (parsed.positionals.length > 2)
    fail(`unexpected argument "${parsed.positionals[2]}".`);
  if (needle.length > MAX_NEEDLE_LENGTH)
    fail(`${command} value is longer than ${MAX_NEEDLE_LENGTH} characters.`);
} else if (parsed.positionals.length > 1) {
  fail(`unexpected argument "${parsed.positionals[1]}".`);
}

const dbPath = flagValue(parsed, "--db", "scratch/customers.sqlite").trim();
// oxlint-disable-next-line no-control-regex -- rejects control characters in a path.
if (dbPath === "" || /[\u0000-\u001F\u007F-\u009F?#]/.test(dbPath))
  fail(`invalid --db path "${dbPath}".`);

const sourceArg = flagValue(parsed, "--source", "");
if (sourceArg !== "" && !isCustomerSource(sourceArg))
  fail(
    `unknown --source "${sourceArg}" (expected one of ${CUSTOMER_SOURCES.join("|")}).`,
  );
const source: CustomerSource | undefined =
  sourceArg === "" ? undefined : sourceArg;

const limitRaw = flagValue(parsed, "--limit", "20");
if (!/^\d+$/.test(limitRaw))
  fail(`--limit must be a whole number between 1 and ${MAX_CUSTOMER_LIMIT}.`);
const limit = Number(limitRaw);
if (limit < 1 || limit > MAX_CUSTOMER_LIMIT)
  fail(`--limit must be between 1 and ${MAX_CUSTOMER_LIMIT}.`);

const agentArg = flagValue(parsed, "--agent", "").trim();
if (agentArg.length > MAX_AGENT_LENGTH)
  fail(`--agent is longer than ${MAX_AGENT_LENGTH} characters.`);
const agentFilter = agentArg === "" ? undefined : { agentContains: agentArg };

const json = hasFlag(parsed, "--json");
const asEnv = hasFlag(parsed, "--env");
const now = new Date().toISOString();
let exitCode = 0;

// oxlint-disable-next-line no-control-regex -- strips control characters from printed ids.
const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/g;

/** Ids safe to emit on an `F402_CUSTOMER_ID=...` line a shell may eval. */
const ENV_SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Strip terminal control characters from untrusted file/DB text before it reaches a TTY or log. */
function safeText(value: string): string {
  return value.replace(CONTROL_CHARS, " ");
}

/** Coerce an untrusted JSON field to bounded, control-free text ("" for non-scalars). */
function cleanField(value: unknown, maxLength: number): string {
  if (typeof value !== "string" && typeof value !== "number") return "";
  return safeText(String(value)).trim().slice(0, maxLength);
}

function warnSkipped(label: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  console.error(
    `customers: warning: skipping ${label}: ${safeText(message).slice(0, 200)}`,
  );
}

const db = openCustomerIndex(`sqlite://${dbPath}`);
try {
  await ensureCustomerSchema(db);

  if (command === "index") {
    const records: CustomerRecord[] = [];

    try {
      const artifact = Bun.file("docs/backtest-4wk-cfb-nba.json");
      if (await artifact.exists()) {
        const report = (await artifact.json()) as {
          customerLeaderboard?: Array<Record<string, unknown>>;
        };
        for (const row of report.customerLeaderboard ?? []) {
          const id = cleanField(row["customerId"], 128);
          if (id === "") continue;
          records.push({
            id,
            source: "artifact",
            agent: cleanField(row["agentId"], 256),
            name: cleanField(row["name"] ?? row["customerName"], 512),
            updatedAt: now,
          });
        }
      }
    } catch (error) {
      warnSkipped("artifact docs/backtest-4wk-cfb-nba.json", error);
    }

    for (const [path, source] of [
      ["enriched_customers_full.json", "demo-book"],
      ["tests/fixtures/backtest/enriched_customers_full.json", "fixture"],
    ] as const) {
      try {
        const file = Bun.file(path);
        if (!(await file.exists())) continue;
        const rows = (await file.json()) as Array<Record<string, unknown>>;
        for (const row of Array.isArray(rows) ? rows : []) {
          const id = cleanField(row["customer_id"] ?? row["customerId"], 128);
          if (id === "") continue;
          records.push({
            id,
            source,
            agent: cleanField(row["agent_id"] ?? row["agentId"], 256),
            name: cleanField(row["name"] ?? row["customer_name"], 512),
            updatedAt: now,
          });
        }
      } catch (error) {
        warnSkipped(`${source} ${path}`, error);
      }
    }

    // Open wagers capture: the capture writes { LIST }, and the helper also reads a bare array.
    const liveWagersFile = Bun.file("data/live-wagers.json");
    if (await liveWagersFile.exists()) {
      try {
        for (const row of liveWagerRows(await liveWagersFile.json())) {
          const id = liveWagerCustomerId(row);
          if (id === null) continue;
          const desc = cleanField(row["ShortDesc"], 505);
          records.push({
            id: cleanField(id, 128),
            source: "live",
            agent: cleanField(row["AgentID"] ?? row["AgentLogin"], 256),
            name: desc === "" ? "" : `Wager: ${desc}`,
            updatedAt: now,
          });
        }
      } catch (error) {
        // signal honesty: an unreadable capture indexes no live rows, but says so
        warnSkipped("live data/live-wagers.json", error);
      }
    }

    // Live harvested profiles
    const liveProfilesFile = Bun.file("reports/harvested-live-profiles.json");
    if (await liveProfilesFile.exists()) {
      try {
        const payload = (await liveProfilesFile.json()) as {
          profiles?: Array<Record<string, unknown>>;
        };
        for (const row of payload.profiles ?? []) {
          const id = cleanField(row["id"], 128);
          if (!id) continue;
          const score = cleanField(row["score"], 64);
          records.push({
            id,
            source: "live",
            agent: cleanField(row["agentId"], 256),
            name:
              score === ""
                ? ""
                : `Live Score: ${score} (${cleanField(row["tier"], 64)})`,
            updatedAt: now,
          });
        }
      } catch (error) {
        // signal honesty: unreadable harvested profiles index no live rows, but says so
        warnSkipped("live reports/harvested-live-profiles.json", error);
      }
    }

    const written = await upsertCustomers(db, records);
    const counts = await countBySource(db);
    console.error(
      `customers: indexed ${written} record(s) into ${dbPath}; db totals: ${counts
        .map((row) => `${safeText(row.source)}=${row.count}`)
        .join(" ")}`,
    );
  } else if (command === "list") {
    const rows = await listCustomers(db, {
      limit,
      ...(source === undefined ? {} : { source }),
      ...(agentFilter === undefined ? {} : agentFilter),
    });
    if (!render(rows, json, asEnv)) exitCode = 1;
  } else if (command === "stats") {
    const summary = await customerStats(db);
    if (json) {
      console.log(
        JSON.stringify(
          {
            records: summary.records,
            distinctCustomerIds: summary.distinctCustomerIds,
            distinctAgents: summary.distinctAgents,
            liveRecords: summary.liveRecords,
            bySource: Object.fromEntries(
              summary.bySource.map((c) => [c.source, c.count]),
            ),
          },
          null,
          2,
        ),
      );
    } else {
      console.log(
        `customers — ${summary.records} indexed records · ${summary.distinctCustomerIds} distinct ids · ${summary.distinctAgents} agents · ${summary.liveRecords} live/capture records`,
      );
      for (const row of summary.bySource)
        console.log(
          `  ${safeText(row.source).padEnd(12)} ${String(row.count).padStart(5)}`,
        );
    }
  } else if (command === "find" || command === "search") {
    const rows =
      command === "find"
        ? await findCustomer(db, needle, agentFilter ?? {})
        : await searchCustomers(db, needle, limit, agentFilter ?? {});

    let displayRows = rows;
    // The dod6 spine row has no agent column value to filter on; never use it to
    // satisfy an --agent-filtered exact lookup.
    if (rows.length === 0 && command === "find" && agentFilter === undefined) {
      const reader = await createDod6V54LifetimeReader(
        "data/sportsdesk_unified_baseline_v54.dodbin",
      );
      const dodMatch = reader?.lookup(needle);
      if (dodMatch) {
        const net = dodMatch.lifetimeNetUsd;
        const netStr =
          net === null
            ? "N/A"
            : `${net < 0 ? "-" : ""}$${Math.abs(net).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
        // A null CLV and a zero-leg spine row are unmeasured, never "+0 bps" or a failed gate.
        const clv = dodMatch.clvBps;
        const clvStr = clv === null ? "n/a" : `${clv >= 0 ? "+" : ""}${clv}bps`;
        const gate =
          dodMatch.clvLegs === 0
            ? "n/a (no measured legs)"
            : dodMatch.sharpCandidateGatePassed
              ? "PASS"
              : "FAIL";
        displayRows = [
          {
            id: needle.toUpperCase(),
            source: "dod6-spine",
            agent: `CLV:${clvStr}`,
            name: `Lifetime Net:${netStr} (${dodMatch.clvLegs} legs, SharpGate:${gate})`,
            updatedAt: new Date().toISOString(),
          },
        ];
      }
    }

    if (!render(displayRows, json, asEnv)) exitCode = 1;
  }
} finally {
  await db.close();
}

if (exitCode !== 0) process.exit(exitCode);

/**
 * Render rows; returns false when the caller asked for output that must not be
 * trusted downstream (no rows, or `--env` for an id that is not shell-safe).
 */
function render(
  rows: readonly CustomerRecord[],
  asJson: boolean,
  env: boolean,
): boolean {
  if (asJson) {
    console.log(JSON.stringify(rows, null, 2));
    return true;
  }
  if (rows.length === 0) {
    console.error("customers: no match. Run `bun run customers index` first.");
    return false;
  }
  for (const row of rows) {
    console.log(
      `${safeText(row.id).padEnd(12)} ${safeText(row.source).padEnd(10)} ${safeText(row.agent).padEnd(14)} ${safeText(row.name)}`.trimEnd(),
    );
  }
  if (env) {
    const id = rows[0]!.id;
    if (!ENV_SAFE_ID.test(id)) {
      console.error(
        `customers: refusing --env for unsafe customer id ${JSON.stringify(id)}.`,
      );
      return false;
    }
    console.log(`F402_CUSTOMER_ID=${id}`);
  }
  return true;
}
