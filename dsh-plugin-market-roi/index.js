/**
 * Read-only DSH Host plugin wiring `bun.yaml` v6.0.0, `rot_color_encoder.ts`,
 * `cents_cell.ts`, `market_id_bitset.ts`, and `cli/r2_market_roi_watch.ts`
 * (`--once`) without modifying the existing 13-view `dsh-plugin`.
 *
 * Host runtime note: Electron's Node main process has no `Bun` global and
 * cannot import `.ts` directly, so every view shells `bun` with `cwd=repoPath`.
 *
 * @module dsh-plugin-sportsdesk-market-roi
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { resolveConfiguredRepoPath } from "./repo_path_resolve.js";

const execFileAsync = promisify(execFile);

export const name = "sportsdesk-market-roi";
export const inject = ["tools"];

const DEFAULT_CONFIG = {
  repoPath: "",
  bunPath: "bun",
  timeoutMs: 30_000,
};

const VALID_VIEWS = new Set([
  "validate_yaml",
  "color_spec",
  "encode_badge",
  "sort_preview",
  "watch_once",
]);

const VALID_SORT_FIELDS = new Set([
  "handle",
  "legs",
  "settled_legs",
  "roi_bps",
  "ppm_market_id",
  "priority_order",
]);

const VALID_SORT_DIRS = new Set(["asc", "desc"]);
const VALID_SPEC_KINDS = new Set(["micro", "team"]);

/**
 * Normalizes untrusted bundle config without importing `@deepseek-ai/schemastery`.
 * @param {unknown} raw
 */
function normalizeConfig(raw) {
  const obj = raw && typeof raw === "object" ? raw : {};
  const repoPath = resolveConfiguredRepoPath(obj.repoPath);
  const bunPath =
    typeof obj.bunPath === "string" && obj.bunPath.trim() !== ""
      ? obj.bunPath.trim()
      : DEFAULT_CONFIG.bunPath;
  const timeoutMs =
    typeof obj.timeoutMs === "number" &&
    Number.isFinite(obj.timeoutMs) &&
    obj.timeoutMs >= 1_000 &&
    obj.timeoutMs <= 120_000
      ? Math.trunc(obj.timeoutMs)
      : DEFAULT_CONFIG.timeoutMs;
  return { repoPath, bunPath, timeoutMs };
}

/**
 * Executes an inline Bun module against `repoPath` and parses JSON stdout.
 * Input payload is passed via env (`PLUGIN_PAYLOAD_JSON`) so shell quoting is never used.
 * @param {{ repoPath: string, bunPath: string, timeoutMs: number }} cfg
 * @param {string} script
 * @param {unknown} payload
 * @param {Record<string, string | undefined>} [extraEnv]
 */
async function runBunJson(cfg, script, payload, extraEnv = {}) {
  const env = {
    ...process.env,
    NO_COLOR: "1",
    PLUGIN_PAYLOAD_JSON: JSON.stringify(payload ?? {}),
    ...extraEnv,
  };
  const { stdout } = await execFileAsync(cfg.bunPath, ["-e", script], {
    cwd: cfg.repoPath,
    timeout: cfg.timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
    env,
  });
  return JSON.parse(stdout.trim());
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function requireNonEmptyString(value, field) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(
      `Invalid or missing "${field}" (expected non-empty string).`,
    );
  }
  return value.trim();
}

/**
 * @param {unknown} value
 * @returns {number}
 */
function requirePositiveInt(value, field) {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error(
      `Invalid or missing "${field}" (expected positive integer).`,
    );
  }
  return value;
}

const VALIDATE_YAML_SCRIPT = `
import { loadRotColorEncoderFromFile, resolveDefaultRotYamlPath } from "./src/lib/rot_color_encoder.ts";
const payload = JSON.parse(process.env.PLUGIN_PAYLOAD_JSON ?? "{}");
const yamlPath = typeof payload.yamlPath === "string" && payload.yamlPath ? payload.yamlPath : resolveDefaultRotYamlPath();
const text = await Bun.file(yamlPath).text();
await loadRotColorEncoderFromFile(yamlPath, { colorEnabled: false });
const raw = Bun.YAML.parse(text);
const microCount = Object.keys(raw.micro_structures ?? {}).length;
const teams = raw.rot_registry?.teams ?? [];
const namespaces = raw.rot_registry?.namespaces ?? {};
let parityOk = true;
for (const t of teams) {
  const ns = namespaces[t.league];
  if (!ns || t.rot < ns.rot_min || t.rot > ns.rot_max || t.side !== (t.rot % 2 === 1 ? "away" : "home")) {
    parityOk = false;
    break;
  }
}
console.log(JSON.stringify({ ok: true, yamlPath, version: raw.version ?? null, microCount, teamCount: teams.length, parityOk }));
`;

const COLOR_SPEC_SCRIPT = `
import { loadRotColorEncoderFromFile } from "./src/lib/rot_color_encoder.ts";
const p = JSON.parse(process.env.PLUGIN_PAYLOAD_JSON ?? "{}");
const enc = await loadRotColorEncoderFromFile(p.yamlPath || undefined, { colorEnabled: false });
const spec = enc.resolveColorSpec(p.kind, p.key);
console.log(JSON.stringify({ ok: true, kind: p.kind, key: p.key, spec }));
`;

const ENCODE_BADGE_SCRIPT = `
import { loadRotColorEncoderFromFile } from "./src/lib/rot_color_encoder.ts";
const p = JSON.parse(process.env.PLUGIN_PAYLOAD_JSON ?? "{}");
const enc = await loadRotColorEncoderFromFile(p.yamlPath || undefined, { colorEnabled: !p.plain, ansiMode: "ansi-16m" });
const line = enc.encodeWagerRow(p.row);
console.log(JSON.stringify({ ok: true, line, plain: enc.toPlainLog(line) }));
`;

const SORT_PREVIEW_SCRIPT = `
import { CentsCell } from "./src/lib/cents_cell.ts";
import { createPpmMarketSortPlugin } from "./src/lib/market_id_bitset.ts";
const p = JSON.parse(process.env.PLUGIN_PAYLOAD_JSON ?? "{}");
const rows = (p.rows ?? []).map((r) => ({
  marketId: r.marketId,
  totalLegs: r.totalLegs,
  settledLegs: r.settledLegs,
  totalStakeCents: BigInt(r.totalStakeCents),
  settledStakeCents: BigInt(r.settledStakeCents),
  netCents: BigInt(r.netCents),
  roiBps: r.roiBps ?? null,
}));
const view = createPpmMarketSortPlugin({
  ppmMarketIds: p.ppmMarketIds,
  sortBy: p.sortBy,
  sortDir: p.sortDir,
}).sort(rows);
const formatted = view.rows.map((r) => ({
  marketId: r.marketId,
  legs: \`\${r.settledLegs}/\${r.totalLegs}\`,
  handle: new CentsCell(r.totalStakeCents, false).format(),
  settledHandle: new CentsCell(r.settledStakeCents, false).format(),
  net: new CentsCell(r.netCents, { colorSign: true, showPlus: true }).format(),
  roiBps: r.roiBps,
  totalStakeCents: r.totalStakeCents.toString(),
  netCents: r.netCents.toString(),
}));
console.log(JSON.stringify({ ok: true, sortBy: view.sortBy, sortDir: view.sortDir, count: formatted.length, rows: formatted }));
`;

/**
 * @param {any} ctx
 * @param {unknown} rawConfig
 */
export function apply(ctx, rawConfig) {
  const cfg = normalizeConfig(rawConfig);

  ctx.tools.register({
    name: "market_roi",
    description:
      "Read-only SportsDesk Market ROI & ROT registry tool backed by bun.yaml v6.0.0, rot_color_encoder.ts, CentsCell, market_id_bitset.ts, and cli/r2_market_roi_watch.ts (--once).",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["view"],
      properties: {
        view: {
          type: "string",
          enum: [...VALID_VIEWS],
          description: "Operation to run.",
        },
        yamlPath: {
          type: "string",
          description: "Optional override path to bun.yaml.",
        },
        kind: {
          type: "string",
          enum: [...VALID_SPEC_KINDS],
          description: "color_spec target table ('micro' or 'team').",
        },
        key: {
          type: ["string", "number"],
          description:
            "color_spec micro code (e.g. 'LIVE') or team ROT (e.g. 301).",
        },
        plain: {
          type: "boolean",
          description: "encode_badge: strip ANSI codes when true.",
        },
        row: {
          type: "object",
          description: "encode_badge input row.",
        },
        rows: {
          type: "array",
          description: "sort_preview rows with stringified integer cents.",
        },
        ppmMarketIds: {
          type: "array",
          items: { type: "integer" },
          description: "Optional ppm_market_id filter list.",
        },
        sortBy: {
          type: "string",
          enum: [...VALID_SORT_FIELDS],
        },
        sortDir: {
          type: "string",
          enum: [...VALID_SORT_DIRS],
        },
        prefix: {
          type: "string",
          description: "watch_once R2 prefix (default rollups/ppm-roi).",
        },
        maxRows: {
          type: "integer",
          description: "watch_once max rendered rows.",
        },
      },
    },
    async execute(rawArgs) {
      const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
      const view = typeof args.view === "string" ? args.view : "";
      if (!VALID_VIEWS.has(view)) {
        return {
          ok: false,
          error: `Unknown view ${JSON.stringify(view)}. Allowed: ${[...VALID_VIEWS].join(", ")}.`,
        };
      }

      try {
        if (view === "validate_yaml") {
          return await runBunJson(cfg, VALIDATE_YAML_SCRIPT, {
            yamlPath:
              typeof args.yamlPath === "string" ? args.yamlPath : undefined,
          });
        }

        if (view === "color_spec") {
          const kind = typeof args.kind === "string" ? args.kind : "";
          if (!VALID_SPEC_KINDS.has(kind)) {
            return {
              ok: false,
              error: `Invalid "kind": expected "micro" or "team".`,
            };
          }
          const key =
            kind === "team"
              ? requirePositiveInt(args.key, "key")
              : requireNonEmptyString(args.key, "key");
          return await runBunJson(cfg, COLOR_SPEC_SCRIPT, {
            yamlPath:
              typeof args.yamlPath === "string" ? args.yamlPath : undefined,
            kind,
            key,
          });
        }

        if (view === "encode_badge") {
          if (!args.row || typeof args.row !== "object") {
            return {
              ok: false,
              error: `Missing "row" object for encode_badge.`,
            };
          }
          return await runBunJson(cfg, ENCODE_BADGE_SCRIPT, {
            yamlPath:
              typeof args.yamlPath === "string" ? args.yamlPath : undefined,
            plain: Boolean(args.plain),
            row: args.row,
          });
        }

        if (view === "sort_preview") {
          if (!Array.isArray(args.rows)) {
            return {
              ok: false,
              error: `Missing "rows" array for sort_preview.`,
            };
          }
          const sortBy =
            typeof args.sortBy === "string" ? args.sortBy : "handle";
          if (!VALID_SORT_FIELDS.has(sortBy)) {
            return {
              ok: false,
              error: `Unknown sortBy ${JSON.stringify(sortBy)}.`,
            };
          }
          const sortDir =
            typeof args.sortDir === "string" ? args.sortDir : undefined;
          if (sortDir !== undefined && !VALID_SORT_DIRS.has(sortDir)) {
            return {
              ok: false,
              error: `Unknown sortDir ${JSON.stringify(sortDir)}.`,
            };
          }
          return await runBunJson(cfg, SORT_PREVIEW_SCRIPT, {
            rows: args.rows,
            ppmMarketIds: Array.isArray(args.ppmMarketIds)
              ? args.ppmMarketIds
              : undefined,
            sortBy,
            sortDir,
          });
        }

        // watch_once (read-only single R2 poll)
        const cliPath = join(cfg.repoPath, "cli/r2_market_roi_watch.ts");
        if (!existsSync(cliPath)) {
          return { ok: false, error: `Missing CLI script: ${cliPath}` };
        }
        const cliArgs = ["run", cliPath, "--once"];
        if (typeof args.prefix === "string" && args.prefix.trim() !== "") {
          cliArgs.push("--prefix", args.prefix.trim());
        }
        if (
          typeof args.sortBy === "string" &&
          VALID_SORT_FIELDS.has(args.sortBy)
        ) {
          cliArgs.push("--sort", args.sortBy);
        }
        if (
          typeof args.sortDir === "string" &&
          VALID_SORT_DIRS.has(args.sortDir)
        ) {
          cliArgs.push("--dir", args.sortDir);
        }
        if (Array.isArray(args.ppmMarketIds) && args.ppmMarketIds.length > 0) {
          cliArgs.push("--markets", args.ppmMarketIds.join(","));
        }
        if (
          typeof args.maxRows === "number" &&
          Number.isInteger(args.maxRows) &&
          args.maxRows > 0
        ) {
          cliArgs.push("--max-rows", String(args.maxRows));
        }
        if (typeof args.yamlPath === "string" && args.yamlPath.trim() !== "") {
          cliArgs.push("--rot-config", args.yamlPath.trim());
        }
        const { stdout, stderr } = await execFileAsync(cfg.bunPath, cliArgs, {
          cwd: cfg.repoPath,
          timeout: cfg.timeoutMs,
          maxBuffer: 4 * 1024 * 1024,
          env: { ...process.env, NO_COLOR: "1" },
        });
        return { ok: true, output: stdout, stderr };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  });
}
