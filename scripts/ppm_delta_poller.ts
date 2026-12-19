/**
 * @file scripts/ppm_delta_poller.ts
 * @description CLI runner bridging live `ppm.sportswidgets.pro` `getBetReport` JSON
 * directly into `ws://127.0.0.1:8790/ingest/ws` (exact cents, pre-masked IPs, zero clipboard).
 *
 * Usage:
 *   bun scripts/ppm_delta_poller.ts --once
 *   bun scripts/ppm_delta_poller.ts --loop --interval-ms 5000 --hours 24
 *   bun scripts/ppm_delta_poller.ts --once --date-filter calcTime --ws-url ws://127.0.0.1:8790/ingest/ws
 */

import {
  createPpmDeltaPoller,
  DEFAULT_PPM_WS_URL,
  PpmHttpError,
  type PpmDateFilterBy,
} from "../lib/ppm_bet_report_poller.ts";
import {
  ensurePpmManagerSession,
  resolvePpmIpMaskSalt,
} from "../lib/ppm_manager_auth.ts";
import { setLineProsIpMaskKey } from "../src/mcp_linepros_stream.ts";

function parseFlagValue(argv: readonly string[], flag: string): string | null {
  const idx = argv.indexOf(flag);
  if (idx === -1) return null;
  return argv[idx + 1] ?? null;
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`ppm_delta_poller — live PPM getBetReport -> WS delta bridge

Options:
  --once                    Run one sync tick and exit (default)
  --loop                    Continuously poll with ±15% jitter
  --interval-ms <ms>        Poll interval in --loop mode (default: 5000)
  --max-backoff-ms <ms>     Max backoff cap on errors (default: 60000)
  --hours <h>               Lookback window in hours (default: 24)
  --date-filter <mode>      logTime | calcTime | betTime (default: logTime)
  --partner-id <id>         Partner ID filter (default: 118)
  --include-test-accounts   Also query agent=TESTACCT, log count, and merge rows
  --ws-url <url>            Ingest WS URL (default: ${DEFAULT_PPM_WS_URL})`);
    process.exit(0);
  }

  const loop = args.includes("--loop");
  const includeTestAccounts = args.includes("--include-test-accounts");
  const intervalRaw = Number(parseFlagValue(args, "--interval-ms") ?? "5000");
  const intervalMs =
    Number.isFinite(intervalRaw) && intervalRaw >= 1_000 ? intervalRaw : 5_000;
  const maxBackoffRaw = Number(
    parseFlagValue(args, "--max-backoff-ms") ?? "60000",
  );
  const maxBackoffMs =
    Number.isFinite(maxBackoffRaw) && maxBackoffRaw >= intervalMs
      ? maxBackoffRaw
      : Math.max(intervalMs, 60_000);
  const hoursRaw = Number(parseFlagValue(args, "--hours") ?? "24");
  const hours = Number.isFinite(hoursRaw) && hoursRaw > 0 ? hoursRaw : 24;
  const rawFilter = parseFlagValue(args, "--date-filter") ?? "logTime";
  const dateFilterBy: PpmDateFilterBy =
    rawFilter === "calcTime" || rawFilter === "betTime" ? rawFilter : "logTime";
  const partnerIds = parseFlagValue(args, "--partner-id") ?? "118";
  const wsUrl = parseFlagValue(args, "--ws-url") ?? DEFAULT_PPM_WS_URL;

  const ipMaskSalt = await resolvePpmIpMaskSalt();
  setLineProsIpMaskKey(ipMaskSalt.key);
  console.error(`[ppm-poller] ipMaskSalt=${ipMaskSalt.source}`);
  const session = await ensurePpmManagerSession();
  await using poller = createPpmDeltaPoller({
    session,
    wsUrl,
    ingestToken: Bun.env.SPORTSDESK_ADMIN_TOKEN,
    dateFilterBy,
    windowSec: Math.round(hours * 3600),
    partnerIds,
    includeTestAccounts,
    refreshSession: () => ensurePpmManagerSession(),
    disposeSessionOnClose: true,
  });

  if (!loop) {
    const res = await poller.pollOnce();
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.rejected === 0 ? 0 : 1);
  }

  let stopping = false;
  let consecutiveFailures = 0;
  const procEvents = process as NodeJS.EventEmitter;
  const onMemoryPressure = (level: unknown): void => {
    const critical = level === "critical";
    console.warn(
      `[ppm-poller] memoryPressure level=${String(level)} action=${critical ? "release-transport+gc" : "gc"}`,
    );
    if (critical) {
      poller.releaseIdleTransport();
    }
    Bun.gc(critical);
  };
  const stop = (): void => {
    stopping = true;
    procEvents.off("memoryPressure", onMemoryPressure);
    poller.close();
  };
  procEvents.on("memoryPressure", onMemoryPressure);
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  while (!stopping) {
    let sleepBaseMs = intervalMs;
    try {
      const res = await poller.pollOnce();
      consecutiveFailures = 0;
      console.log(
        `[ppm-poller] transport=${res.transport} filter=${res.dateFilterBy} queried=${res.rowsQueried} testAcct=${res.testAcctQueried ?? "off"} fetched=${res.fetched} skipped=${res.skippedInvalid} deltas=${res.deltasSent} resync=${res.resynced} ins=${res.inserted} upd=${res.updated} rej=${res.rejected} ip=v4:${res.ipFamilies.v4}/v6:${res.ipFamilies.v6} fetch=${res.fetchMs}ms map=${res.mapMs}ms send=${res.sendMs}ms total=${res.durationMs}ms`,
      );
    } catch (err) {
      consecutiveFailures += 1;
      const retryAfterMs =
        err instanceof PpmHttpError && err.retryAfterMs !== null
          ? err.retryAfterMs
          : 0;
      const expMs = intervalMs * 2 ** Math.min(consecutiveFailures, 4);
      sleepBaseMs = Math.min(maxBackoffMs, Math.max(expMs, retryAfterMs));
      console.error(
        `[ppm-poller] error (attempt=${consecutiveFailures} nextBackoff~${sleepBaseMs}ms): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (stopping) break;
    const jitter = 0.85 + Math.random() * 0.3;
    await Bun.sleep(Math.round(sleepBaseMs * jitter));
  }
}
