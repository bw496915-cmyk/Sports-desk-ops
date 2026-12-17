/**
 * GSLive page audit: fetches the Partner 118 live/prematch page, extracts the
 * `gsLiveCfg` Angular constants (evaluated against a stub `angular.module`
 * recorder so JS literals parse properly), redacts credential-shaped keys,
 * and asserts the deployment constants this repo builds against.
 *
 * Usage:
 *   bun scripts/gslive-page-audit.ts [--url <url>] [--lenient]
 *
 * Env overrides: GSLIVE_PAGE_URL. Exit 1 on fetch/parse failure or assertion
 * drift, unless --lenient. Secret-shaped values are never printed.
 */
import { parseArgs } from "node:util";

const SECRET_KEY = /CREDENTIAL|PRINCIPAL|SECRET|TOKEN|PASS|LINE_SET|SESSION/i;

export interface GsLiveAudit {
  readonly url: string;
  readonly htmlBytes: number;
  readonly constants: Readonly<Record<string, unknown>>;
  readonly assertions: readonly {
    readonly name: string;
    readonly ok: boolean;
    readonly detail: string;
  }[];
  readonly reactInterfaceCount: number;
  readonly propSingularTypos: readonly string[];
  readonly hasTestIds: boolean;
  readonly stylesheets: readonly string[];
  readonly components: readonly string[];
}

interface ExpectedConstant {
  readonly key: string;
  readonly expected: unknown;
}

/** Deployment constants the PPM/socket layer in this repo is built against. */
const EXPECTED_CONSTANTS: readonly ExpectedConstant[] = [
  { key: "FLAVOR", expected: "prematch" },
  { key: "DEPLOY_ENV", expected: "production-prematch" },
  { key: "PARTNER_ID", expected: "118" },
  { key: "PARTNER_NAME", expected: "BK2" },
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Evaluates the gsLiveCfg script body against a stub angular.module that
 * records .constant() calls. The snippet only registers constants on the
 * stub; no vendor code paths execute beyond the chain calls themselves.
 */
export function parseGsLiveCfg(html: string): Record<string, unknown> {
  const match =
    /<script[^>]*id=["']gsLiveCfg["'][^>]*>([\s\S]*?)<\/script>/i.exec(html);
  if (match === null) {
    throw new Error("ERR_GSLIVE_CFG_NOT_FOUND");
  }
  const calls: [string, unknown][] = [];
  const mod = {
    constant(key: string, value: unknown) {
      calls.push([key, value]);
      return mod;
    },
  };
  const angular = { module: () => mod };
  new Function("angular", match[1] ?? "")(angular);
  return Object.fromEntries(calls);
}

export function redactConstants(
  constants: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(constants)) {
    out[key] = SECRET_KEY.test(key) ? "[REDACTED]" : value;
  }
  const prefs = out.PARTNER_PREFERENCES;
  if (isRecord(prefs)) {
    const { customWebSocketUrl, useCustomWebSocket, linesService } = prefs;
    out.PARTNER_PREFERENCES = {
      keyCount: Object.keys(prefs).length,
      customWebSocketUrl: customWebSocketUrl ?? null,
      useCustomWebSocket: useCustomWebSocket ?? null,
      linesService: linesService ?? null,
    };
  }
  if (isRecord(out.CURRENCY_SYMBOLS)) {
    out.CURRENCY_SYMBOLS = `[${Object.keys(out.CURRENCY_SYMBOLS).length} currencies]`;
  }
  if (Array.isArray(out.LANGUAGES)) {
    out.LANGUAGES = `[${out.LANGUAGES.length} locales]`;
  }
  return out;
}

export function auditGsLiveHtml(html: string, url: string): GsLiveAudit {
  const parsed = parseGsLiveCfg(html);
  const assertions: GsLiveAudit["assertions"][number][] = [];
  for (const { key, expected } of EXPECTED_CONSTANTS) {
    const actual = parsed[key];
    assertions.push({
      name: key,
      ok: actual === expected,
      detail:
        actual === expected
          ? `${key}=${JSON.stringify(actual)}`
          : `${key}=${JSON.stringify(actual)} expected ${JSON.stringify(expected)}`,
    });
  }
  const prefs = isRecord(parsed.PARTNER_PREFERENCES)
    ? parsed.PARTNER_PREFERENCES
    : null;
  const socketUrl = prefs?.customWebSocketUrl;
  assertions.push({
    name: "customWebSocketUrl",
    ok: socketUrl === "wss://pandora.ganchrow.com",
    detail: `customWebSocketUrl=${JSON.stringify(socketUrl ?? null)}`,
  });

  const reactTags = [...html.matchAll(/<react-interface\b[^>]*>/gi)].map(
    (m) => m[0] ?? "",
  );
  const propSingularTypos = reactTags
    .filter((tag) => /\bprop\s*:/u.test(tag) && !/\bprops\s*:/u.test(tag))
    .map((tag) => tag.replace(/\s+/gu, " ").slice(0, 220));
  const stylesheets = [
    ...html.matchAll(/<link[^>]*rel=["']stylesheet["'][^>]*>/gi),
  ].map(
    (match) =>
      match[0]?.match(/href=["']([^"']+)["']/i)?.[1] ??
      (match[0] ?? "").slice(0, 80),
  );
  const components = [
    ...new Set(
      [...html.matchAll(/component:\s*'([^']+)'/g)].map((m) => m[1] ?? ""),
    ),
  ].sort();

  return {
    url,
    htmlBytes: html.length,
    constants: redactConstants(parsed),
    assertions,
    reactInterfaceCount: reactTags.length,
    propSingularTypos,
    hasTestIds: /data-testid=/iu.test(html),
    stylesheets,
    components,
  };
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      url: { type: "string" },
      lenient: { type: "boolean", default: false },
    },
  });
  const url =
    values.url ??
    process.env.GSLIVE_PAGE_URL ??
    "https://ppm.sportswidgets.pro/live/";
  let html: string;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    html = await response.text();
  } catch (error) {
    console.error(
      JSON.stringify({
        error: "ERR_GSLIVE_FETCH_FAILED",
        detail: String(error),
      }),
    );
    return 1;
  }
  let audit: GsLiveAudit;
  try {
    audit = auditGsLiveHtml(html, url);
  } catch (error) {
    console.error(
      JSON.stringify({
        error:
          error instanceof Error ? error.message : "ERR_GSLIVE_CFG_NOT_FOUND",
        bytes: html.length,
      }),
    );
    return 1;
  }
  console.log(JSON.stringify(audit, null, 2));
  const failed = audit.assertions.filter((a) => !a.ok);
  if (failed.length > 0) {
    for (const assertion of failed) {
      console.error(`drift: ${assertion.detail}`);
    }
    return values.lenient === true ? 0 : 1;
  }
  return 0;
}

if (import.meta.main) {
  process.exit(await main());
}
