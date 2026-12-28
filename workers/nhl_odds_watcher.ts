#!/usr/bin/env bun
/**
 * OS-level NHL Pre-Tip (T-60m) Multi-Book Odds Movement Watcher (Cloudflare Workers `scheduled()` shape).
 *
 * Monitors NHL Moneyline + Total line/price movements from T-60m to puck drop,
 * ranks first-mover vs last-mover sportsbooks per wave, and persists deduped alerts.
 *
 * Register with Bun (launchd on macOS / crontab on Linux):
 *   bun run nhl:odds:watcher --install-os --schedule "*\/5 * * * *"
 *   bun run nhl:odds:watcher --once --dry-run --r2 --dates 2026-11-12
 *
 * @see https://bun.com/docs/runtime/cron
 * @see lib/bun_cron.ts
 */
import {
  bunCronLaunchAgentPlistPath,
  bunCronMacLogPaths,
  formatCronScheduleLine,
  installOsCronJob,
  isBunOsCronInvocation,
  previewCronSchedule,
  removeOsCronJob,
} from "../lib/bun_cron.ts";
import {
  flagValue,
  hasFlag,
  parseCliArgs,
  printHelp,
  wantsHelp,
} from "../lib/cli_args.ts";
import { NhlOddsWatcher } from "../lib/nhl_odds_watcher.ts";
import { DEFAULT_NHL_PRETIP_CONFIG } from "../lib/pretip_odds_movement.ts";

const OS_CRON_TITLE = "sportsdesk-nhl-odds-watcher";
const DEFAULT_SCHEDULE = "*/5 * * * *";

const HELP = `
nhl:odds:watcher — NHL T-60m multi-book ML + Total movement & lead/lag watcher

Usage:
  bun run nhl:odds:watcher [flags]

Flags:
  --once                    Run one poll immediately
  --dry-run                 Preview alerts without sending Telegram or appending JSONL
  --no-write-state          Do not persist state file on this run
  --install-os              Register OS-level Bun.cron job (default: ${DEFAULT_SCHEDULE})
  --remove-os               Unregister OS-level Bun.cron job
  --schedule <cron>         Cron expression for --install-os (default: ${DEFAULT_SCHEDULE})
  --r2                      Load 4c-odds-archive, desk-archive, and PPM overlay from R2
  --no-ppm-overlay          Skip live PPM Partner 118 overlay when reading R2
  --publish-r2              Publish latest-report.json to sportsdesk-ops-reports/nhl-odds-watcher/
  --local-fourc             Load local 4C probe corpus via resolveFourcRoot()
  --input <path>            Explicit .jsonl / .jsonl.zst / .json file (repeatable)
  --dates <YYYY-MM-DD,...>  Filter R2/local 4C dates (comma-separated)
  --state <path>            Override state JSON path
  --alerts-out <path>       Override alerts JSONL path
  --window-min <N>          Pre-tip window minutes (default: 60)
  --min-prob-pts <N>        Minimum implied probability move in pts (default: 1.5)
  --min-total-line <N>      Minimum total line shift (default: 0.5)
  --json                    Print full JSON tick result to stdout
  -h, --help                Show help

OS Cron Title: ${OS_CRON_TITLE}
`.trim();

function splitCsv(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

export default {
  async scheduled(controller: Bun.CronController): Promise<void> {
    console.error(
      JSON.stringify({
        signal: "NHL_ODDS_WATCHER_OS_FIRE",
        type: controller.type,
        cron: controller.cron,
        scheduledTime: controller.scheduledTime,
      }),
    );
    const result = await NhlOddsWatcher.runWatcherTick({
      useR2: true,
      includePpmOverlay: true,
      includeDeskLatest: true,
      publishR2: true,
      sendTelegram: true,
    });
    console.error(
      `[nhl-odds-watcher] ${JSON.stringify({
        ok: result.ok,
        newWaveCount: result.newWaveCount,
        totalWaveCount: result.totalWaveCount,
        eventCount: result.eventCount,
        bookCount: result.bookCount,
        alertedTelegram: result.alertedTelegram,
        publishedR2: result.publishedR2,
        skippedReason: result.skippedReason ?? null,
      })}`,
    );
  },
};

async function runCli(): Promise<void> {
  const parsed = parseCliArgs(process.argv.slice(2), {
    valueFlags: [
      "--schedule",
      "--input",
      "--dates",
      "--state",
      "--alerts-out",
      "--window-min",
      "--min-prob-pts",
      "--min-total-line",
    ],
  });

  if (wantsHelp(parsed)) {
    printHelp(HELP);
    process.exit(0);
  }

  const schedule = flagValue(parsed, "--schedule", DEFAULT_SCHEDULE).trim();

  if (hasFlag(parsed, "--remove-os")) {
    await removeOsCronJob(OS_CRON_TITLE);
    console.error(`nhl:odds:watcher: removed OS job "${OS_CRON_TITLE}"`);
    return;
  }

  if (hasFlag(parsed, "--install-os")) {
    const preview = previewCronSchedule(schedule);
    await installOsCronJob({
      workerImportMetaUrl: import.meta.url,
      schedule,
      title: OS_CRON_TITLE,
    });
    const logs = bunCronMacLogPaths(OS_CRON_TITLE);
    console.error(
      `nhl:odds:watcher: installed OS job "${OS_CRON_TITLE}" (re-install overwrites schedule)`,
    );
    console.error(formatCronScheduleLine(preview));
    console.error(`plist: ${bunCronLaunchAgentPlistPath(OS_CRON_TITLE)}`);
    console.error(`logs:  ${logs.stdout}`);
    console.error(`       ${logs.stderr}`);
    return;
  }

  const inputs = parsed.values.get("--input") ?? [];
  const datesRaw = flagValue(parsed, "--dates", "");
  const dates = datesRaw === "" ? [] : splitCsv(datesRaw);
  const useR2 =
    hasFlag(parsed, "--r2") ||
    (inputs.length === 0 && !hasFlag(parsed, "--local-fourc"));
  const windowMin = Number(
    flagValue(
      parsed,
      "--window-min",
      String(DEFAULT_NHL_PRETIP_CONFIG.windowBeforeTipMs / 60_000),
    ),
  );
  const minProbDeltaPct = Number(
    flagValue(
      parsed,
      "--min-prob-pts",
      String(DEFAULT_NHL_PRETIP_CONFIG.minProbDeltaPct),
    ),
  );
  const minTotalLineDelta = Number(
    flagValue(
      parsed,
      "--min-total-line",
      String(DEFAULT_NHL_PRETIP_CONFIG.minTotalLineDelta),
    ),
  );
  const statePath = flagValue(parsed, "--state", "");
  const alertsPath = flagValue(parsed, "--alerts-out", "");

  const result = await NhlOddsWatcher.runWatcherTick({
    inputs,
    dates,
    useLocalFourc: hasFlag(parsed, "--local-fourc"),
    useR2,
    includeDeskLatest: useR2,
    includePpmOverlay: useR2 && !hasFlag(parsed, "--no-ppm-overlay"),
    publishR2: hasFlag(parsed, "--publish-r2"),
    dryRun: hasFlag(parsed, "--dry-run"),
    writeState: !hasFlag(parsed, "--no-write-state") && !hasFlag(parsed, "--dry-run"),
    ...(statePath === "" ? {} : { statePath }),
    ...(alertsPath === "" ? {} : { alertsPath }),
    config: {
      windowBeforeTipMs: windowMin * 60_000,
      minProbDeltaPct,
      minTotalLineDelta,
    },
  });

  if (hasFlag(parsed, "--json")) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    console.error(
      `[nhl-odds-watcher] newWaves=${result.newWaveCount} totalWaves=${result.totalWaveCount} events=${result.eventCount} books=${result.bookCount} alerted=${result.alertedTelegram} skipped=${result.skippedReason ?? "none"}`,
    );
  }
}

if (import.meta.main && !isBunOsCronInvocation(process.argv)) {
  const parsed = parseCliArgs(process.argv.slice(2), {
    valueFlags: [
      "--schedule",
      "--input",
      "--dates",
      "--state",
      "--alerts-out",
      "--window-min",
      "--min-prob-pts",
      "--min-total-line",
    ],
  });
  if (
    !wantsHelp(parsed) &&
    !hasFlag(parsed, "--once") &&
    !hasFlag(parsed, "--install-os") &&
    !hasFlag(parsed, "--remove-os")
  ) {
    console.error(
      "nhl:odds:watcher: pass --once, --install-os, --remove-os, or --help",
    );
    process.exit(2);
  }
  await runCli();
}
