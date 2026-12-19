/**
 * @file cli/r2_market_roi_watch.ts
 * @description Live CLI dashboard / tail viewer that polls Cloudflare R2
 * `latest.meta.json`, downloads & SHA-256 verifies `latest.json.zst` on change,
 * and renders formatted MarketRoi tables using `Bun.inspect.table`.
 *
 * Usage:
 *   bun run cli/r2_market_roi_watch.ts --interval 2000 --sort handle --markets 1,3,5,6
 *   bun run cli/r2_market_roi_watch.ts --once
 */

import { nanoseconds, sleep, stripANSI } from "bun";
import { parseArgs, styleText, type InspectColor } from "node:util";
import {
  createPpmMarketSortPlugin,
  resolveMarket,
  type MarketRoiRow,
  type MarketSortDir,
  type MarketSortField,
} from "../src/lib/market_id_bitset.ts";
import { CentsCell, INSPECT_CUSTOM } from "../src/lib/cents_cell.ts";
import {
  createR2ClientFromEnv,
  readAndVerifyLatestMarketRoiSnapshot,
  wrapS3ClientAsStore,
  type MarketRoiSnapshotPayload,
  type SnapshotPublishReceipt,
} from "../src/lib/r2_market_roi_publisher.ts";
import {
  loadRotColorEncoderFromFile,
  resolveColorEnabled,
  type RotColorEncoder,
} from "../src/lib/rot_color_encoder.ts";

const ALLOWED_SORT_FIELDS: ReadonlySet<MarketSortField> = new Set([
  "handle",
  "legs",
  "settled_legs",
  "roi_bps",
  "ppm_market_id",
  "priority_order",
]);

function parseSortField(raw: string): MarketSortField {
  for (const f of ALLOWED_SORT_FIELDS) {
    if (f === raw) return f;
  }
  throw new Error(
    `Unknown --sort ${JSON.stringify(raw)}. Allowed: ${[...ALLOWED_SORT_FIELDS].join(", ")}.`,
  );
}

function parseSortDir(raw: string | undefined): MarketSortDir {
  if (raw === undefined || raw === "desc") return "desc";
  if (raw === "asc") return "asc";
  throw new Error(`Unknown --dir ${JSON.stringify(raw)}. Allowed: asc, desc.`);
}

/** Leaf token so `Bun.inspect.table` emits unescaped ANSI codes when colors are enabled. */
function styledCell(
  text: string,
  color: InspectColor | readonly InspectColor[],
  colorsEnabled: boolean,
): unknown {
  if (!colorsEnabled) return text;
  const formatted = Array.isArray(color)
    ? styleText([...color], text, { validateStream: false })
    : styleText(color, text, { validateStream: false });
  return {
    [INSPECT_CUSTOM]() {
      return formatted;
    },
  };
}

/** Hydrates decimal-string cents from JSON snapshot rows into `bigint` `MarketRoiRow`s. */
export function hydrateSnapshotRows(
  payload: MarketRoiSnapshotPayload,
): MarketRoiRow[] {
  return payload.rows.map((r) => ({
    marketId: r.marketId,
    totalLegs: r.totalLegs,
    settledLegs: r.settledLegs,
    totalStakeCents: BigInt(r.totalStakeCents),
    settledStakeCents: BigInt(r.settledStakeCents),
    netCents: BigInt(r.netCents),
    roiBps: r.roiBps,
  }));
}

/** Strips all ANSI color and cursor-control sequences for plain-text/R2 audit sinks. */
export function toPlainAuditFrame(
  frame: string,
  rotEncoder?: RotColorEncoder,
): string {
  const withoutCursor = frame.replaceAll("\x1b[2J\x1b[H", "");
  return rotEncoder
    ? rotEncoder.toPlainLog(withoutCursor)
    : stripANSI(withoutCursor);
}

export function renderDashboardFrame(
  snapshot: MarketRoiSnapshotPayload,
  manifest: SnapshotPublishReceipt,
  options: {
    readonly prefix: string;
    readonly intervalMs: number;
    readonly sortBy: MarketSortField;
    readonly sortDir: MarketSortDir;
    readonly ppmMarketIds?: readonly number[] | undefined;
    readonly maxRows?: number;
    readonly rotEncoder?: RotColorEncoder;
    readonly fetchMs: number;
    readonly colors: boolean;
    readonly isTty: boolean;
    readonly nowMs?: number;
  },
): string {
  const sortPlugin = createPpmMarketSortPlugin({
    ppmMarketIds: options.ppmMarketIds,
    sortBy: options.sortBy,
    sortDir: options.sortDir,
  });

  const view = sortPlugin.sort(hydrateSnapshotRows(snapshot));
  const visibleRows =
    options.maxRows !== undefined && options.maxRows > 0
      ? view.rows.slice(0, options.maxRows)
      : view.rows;
  const nowMs = options.nowMs ?? Date.now();
  const ageSec = Math.max(
    0,
    Math.round((nowMs - Date.parse(snapshot.generatedAt)) / 1000),
  );

  const tableRows = visibleRows.map((r) => {
    const meta = resolveMarket(r.marketId);
    const roiCell =
      r.roiBps === null
        ? styledCell("OPEN", "yellow", options.colors)
        : styledCell(
            `${r.roiBps >= 0 ? "+" : ""}${(r.roiBps / 100).toFixed(2)}%`,
            r.roiBps >= 0 ? "green" : "red",
            options.colors,
          );

    return {
      ID: r.marketId,
      Market: meta
        ? `${meta.short_name ?? `PPM_${r.marketId}`} (${meta.ppm_name})`
        : `PPM_${r.marketId}`,
      Legs: `${r.settledLegs}/${r.totalLegs}`,
      Handle: new CentsCell(r.totalStakeCents, { colorSign: options.colors }),
      Settled: new CentsCell(r.settledStakeCents, {
        colorSign: options.colors,
      }),
      Net: new CentsCell(r.netCents, { colorSign: options.colors }),
      ROI: roiCell,
    };
  });

  let headerTitle: string;
  if (options.rotEncoder) {
    try {
      headerTitle = `${options.rotEncoder.microBadge("LIVE", "WATCH")} — PPM MARKET ROI ROLLUP`;
    } catch {
      headerTitle = options.colors
        ? styleText(["bold", "cyanBright"], "PPM MARKET ROI — LIVE R2 ROLLUP", {
            validateStream: false,
          })
        : "PPM MARKET ROI — LIVE R2 ROLLUP";
    }
  } else {
    headerTitle = options.colors
      ? styleText(["bold", "cyanBright"], "PPM MARKET ROI — LIVE R2 ROLLUP", {
          validateStream: false,
        })
      : "PPM MARKET ROI — LIVE R2 ROLLUP";
  }

  const statusLine = [
    `Snapshot: ${snapshot.snapshotId.slice(0, 8)}…`,
    `Generated: ${snapshot.generatedAt} (${ageSec}s ago)`,
    `Unique ${snapshot.lookbackDays}d Markets: ${snapshot.uniqueMarketsNDays}`,
    `Legs: ${snapshot.counters.ingestedCount.toLocaleString()} (rejected=${snapshot.counters.rejectedCount})`,
    `Payload: ${manifest.compressedBytes.toLocaleString()}B zstd / ${manifest.rawBytes.toLocaleString()}B raw (${options.fetchMs.toFixed(1)}ms)`,
    `Sort: ${view.sortBy}:${view.sortDir}`,
  ].join(" | ");

  const tableStr =
    tableRows.length > 0
      ? Bun.inspect.table(
          tableRows,
          ["ID", "Market", "Legs", "Handle", "Settled", "Net", "ROI"],
          { colors: options.colors },
        )
      : "(no active markets matching filter)";

  const clearPrefix =
    options.isTty && options.colors ? "\x1b[2J\x1b[H" : `${"─".repeat(80)}\n`;

  return `${clearPrefix}${headerTitle}\n${statusLine}\n${tableStr}\n`;
}

if (import.meta.main) {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      prefix: { type: "string", default: "rollups/ppm-roi" },
      interval: { type: "string", default: "2000" },
      sort: { type: "string", default: "handle" },
      dir: { type: "string" },
      markets: { type: "string" },
      "max-rows": { type: "string" },
      "rot-config": { type: "string" },
      "audit-log": { type: "string" },
      once: { type: "boolean", default: false },
    },
  });

  const store = wrapS3ClientAsStore(createR2ClientFromEnv());
  const prefix = values.prefix.replace(/^\/+|\/+$/g, "");
  const manifestKey = `${prefix}/latest.meta.json`;
  const intervalMs = Math.max(250, Number(values.interval) || 2000);
  const sortBy = parseSortField(values.sort);
  const sortDir = parseSortDir(values.dir);
  const rawMaxRows = Number(values["max-rows"] ?? Bun.env.WATCH_MAX_ROWS ?? 25);
  const maxRows =
    Number.isInteger(rawMaxRows) && rawMaxRows > 0 ? rawMaxRows : 25;
  const auditLogPath = values["audit-log"] ?? Bun.env.WATCH_AUDIT_LOG;
  const ppmMarketIds = values.markets
    ? values.markets
        .split(",")
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n) && n > 0)
    : undefined;

  const isTty = Boolean(process.stdout.isTTY);
  const colors = resolveColorEnabled();
  const rotEncoder = values["rot-config"]
    ? await loadRotColorEncoderFromFile(values["rot-config"], {
        colorEnabled: colors,
      })
    : undefined;

  let running = true;
  let lastRenderedSha = "";
  let cachedPayload: MarketRoiSnapshotPayload | null = null;
  let cachedManifest: SnapshotPublishReceipt | null = null;

  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      running = false;
      if (isTty && colors) {
        process.stdout.write("\x1b[?25h\n");
      }
      process.exit(0);
    });
  }

  if (isTty && colors && !values.once) {
    process.stdout.write("\x1b[?25l");
  }

  while (running) {
    const t0 = nanoseconds();
    try {
      const metaBytes = await store.getBytes(manifestKey);
      const manifest = JSON.parse(
        new TextDecoder("utf-8").decode(metaBytes),
      ) as SnapshotPublishReceipt;

      let fetchMs = (nanoseconds() - t0) / 1_000_000;

      if (manifest.sha256Hex !== lastRenderedSha || cachedPayload === null) {
        const verified = await readAndVerifyLatestMarketRoiSnapshot(store, {
          prefix,
        });
        cachedPayload = verified.payload;
        cachedManifest = verified.receipt;
        lastRenderedSha = verified.receipt.sha256Hex;
        fetchMs = (nanoseconds() - t0) / 1_000_000;
      }

      if (cachedPayload && cachedManifest) {
        const frame = renderDashboardFrame(cachedPayload, cachedManifest, {
          prefix,
          intervalMs,
          sortBy,
          sortDir,
          ppmMarketIds,
          maxRows,
          ...(rotEncoder ? { rotEncoder } : {}),
          fetchMs,
          colors,
          isTty: isTty && !values.once,
        });
        process.stdout.write(frame);
        if (auditLogPath) {
          await Bun.write(auditLogPath, toPlainAuditFrame(frame, rotEncoder));
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(
        `[r2-watch] poll error (${new Date().toISOString()}): ${msg}\n`,
      );
    }

    if (values.once) break;
    await sleep(intervalMs);
  }
}
