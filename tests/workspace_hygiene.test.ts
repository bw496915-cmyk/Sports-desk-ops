import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  runWorkspaceHygieneCheck,
  scrubHopHeaders,
} from "../scripts/check_workspace_hygiene.ts";
import { HYGIENE_FAULTS } from "../src/errors.ts";

const tempDirs: string[] = [];

function makeTempWorkspace(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "sportsdesk-hygiene-"));
  tempDirs.push(dir);
  for (const [relPath, content] of Object.entries(files)) {
    const abs = join(dir, relPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("runWorkspaceHygieneCheck", () => {
  test("catches root and nested SQLite files while skipping ignored dirs and dot-dirs", async () => {
    const dir = makeTempWorkspace({
      "root.sqlite": "",
      "data/ledger.db-wal": "",
      "sub/cache.sqlite3": "",
      "node_modules/pkg/ignored.sqlite": "",
      "workers/ppm-live-ticks/node_modules/pkg/nested.sqlite": "",
      "Scratch/local-debug.sqlite": "",
      "reports/security/audit.sqlite": "",
      ".wrangler/state/v3/d1/miniflare.sqlite": "",
      "dist/bundle.db": "",
    });

    const violations = await runWorkspaceHygieneCheck(dir);
    expect(violations.map((v) => [v.fault.code, v.path])).toEqual([
      [HYGIENE_FAULTS.ERR_OPS_LOCAL_SQLITE.code, "data/ledger.db-wal"],
      [HYGIENE_FAULTS.ERR_OPS_LOCAL_SQLITE.code, "root.sqlite"],
      [HYGIENE_FAULTS.ERR_OPS_LOCAL_SQLITE.code, "sub/cache.sqlite3"],
    ]);
  });

  test("catches JSON and sharded dumps without duplicates while allowing config/schema/fixtures", async () => {
    const dir = makeTempWorkspace({
      "gslive-dump.json": "{}",
      "data/wagers-export.json": "{}",
      "shard-1.json": "{}",
      "data/shard-01.json": "{}",
      "data/dump-100.ndjson": "",
      "data/gslive-shard-02.json": "{}", // matches both snapshot + sharded; must dedupe
      "data/chunk-alpha.json": "{}", // non-numeric suffix, not a snapshot keyword
      "config/wagers.json": "{}",
      "schema/wagers_field_contract.json": "{}",
      "tests/fixtures/gslive-steam-index.json": "{}",
      "Scratch/wagers-wire.json": "{}",
    });

    const violations = await runWorkspaceHygieneCheck(dir);
    expect(violations.map((v) => [v.fault.code, v.path])).toEqual([
      [HYGIENE_FAULTS.ERR_OPS_LOCAL_SNAPSHOT.code, "data/dump-100.ndjson"],
      [HYGIENE_FAULTS.ERR_OPS_LOCAL_SNAPSHOT.code, "data/gslive-shard-02.json"],
      [HYGIENE_FAULTS.ERR_OPS_LOCAL_SNAPSHOT.code, "data/shard-01.json"],
      [HYGIENE_FAULTS.ERR_OPS_LOCAL_SNAPSHOT.code, "data/wagers-export.json"],
      [HYGIENE_FAULTS.ERR_OPS_LOCAL_SNAPSHOT.code, "gslive-dump.json"],
      [HYGIENE_FAULTS.ERR_OPS_LOCAL_SNAPSHOT.code, "shard-1.json"],
    ]);
  });

  test("excludes *.test.ts and *.spec.ts from Partner 118 source checks (extglob backtracking regression)", async () => {
    const dir = makeTempWorkspace({
      "src/gslive_groups.test.ts":
        'const x: Fantasy402Row = { sId: "-1" }; fetch("/manager-tools/agents/");',
      "tests/gslive_agents.spec.tsx":
        'const y: PaddedCustomerId = "1"; fetch("/manager-tools/groups/");',
      "src/gslive_clean.ts": 'export const sId = "";',
      "workers/ppm-live-ticks/node_modules/pkg/gslive_vendor.ts":
        'const z: F402Ticket = { sId: "-1" };',
    });

    const violations = await runWorkspaceHygieneCheck(dir);
    expect(violations).toHaveLength(0);
  });

  test("detects domain bleed, raw sId '-1' sentinel, and groups/agents endpoint coupling", async () => {
    const dir = makeTempWorkspace({
      "gslive_root_bleed.ts": "export type T = F402WagerRow;",
      "src/gslive_wire.ts": 'export const payload = { sId: "-1" };',
      "src/gslive_groups_client.ts":
        'export const url = "/manager-tools/agents/?name=ADAM";',
      "src/gslive_agents_client.ts":
        'export const url = "/manager-tools/groups/";',
      "src/gslive_bridge_allowed.ts": "export type Allowed = Fantasy402Bridge;",
    });

    const violations = await runWorkspaceHygieneCheck(dir, {
      allowDomainBleedPaths: new Set(["src/gslive_bridge_allowed.ts"]),
    });

    expect(violations.map((v) => [v.fault.code, v.path])).toEqual([
      [HYGIENE_FAULTS.ERR_DOD_DOMAIN_BLEED.code, "gslive_root_bleed.ts"],
      [
        HYGIENE_FAULTS.ERR_GSLIVE_ENDPOINT_COUPLING.code,
        "src/gslive_agents_client.ts",
      ],
      [
        HYGIENE_FAULTS.ERR_GSLIVE_ENDPOINT_COUPLING.code,
        "src/gslive_groups_client.ts",
      ],
      [HYGIENE_FAULTS.ERR_GSLIVE_WIRE_CONTRACT.code, "src/gslive_wire.ts"],
    ]);
  });

  test("CLI exits 0 on clean root and 1 on dirty root with structured JSON output", () => {
    const cleanDir = makeTempWorkspace({
      "src/gslive_ok.ts": "export const ok = true;",
    });
    const dirtyDir = makeTempWorkspace({
      "src/gslive_bad.ts": 'export const wire = { sId: "-1" };',
    });

    const cleanProc = Bun.spawnSync({
      cmd: [
        process.execPath,
        "scripts/check_workspace_hygiene.ts",
        "--root",
        cleanDir,
        "--json",
      ],
      cwd: join(import.meta.dir, ".."),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(cleanProc.exitCode, cleanProc.stderr.toString()).toBe(0);
    const cleanReport = JSON.parse(cleanProc.stdout.toString()) as {
      ok: boolean;
      count: number;
    };
    expect(cleanReport.ok).toBe(true);
    expect(cleanReport.count).toBe(0);

    const dirtyProc = Bun.spawnSync({
      cmd: [
        process.execPath,
        "scripts/check_workspace_hygiene.ts",
        "--root",
        dirtyDir,
        "--json",
      ],
      cwd: join(import.meta.dir, ".."),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(dirtyProc.exitCode).toBe(1);
    const dirtyReport = JSON.parse(dirtyProc.stdout.toString()) as {
      ok: boolean;
      count: number;
      violations: Array<{ code: string; path: string }>;
    };
    expect(dirtyReport.ok).toBe(false);
    expect(dirtyReport.count).toBe(1);
    expect(dirtyReport.violations[0]).toMatchObject({
      code: HYGIENE_FAULTS.ERR_GSLIVE_WIRE_CONTRACT.code,
      path: "src/gslive_bad.ts",
    });
  });
});

describe("scrubHopHeaders", () => {
  test("strips hop-by-hop headers case-insensitively and preserves multi-value Set-Cookie", () => {
    const upstream = new Headers();
    upstream.append("set-cookie", "GSID=sess-1; Path=/; HttpOnly");
    upstream.append("set-cookie", "ganchrowSessionId=gate-2; Path=/");
    upstream.set("Connection", "keep-alive");
    upstream.set("Transfer-Encoding", "chunked");
    upstream.set("X-Request-Id", "req-42");

    const cleaned = scrubHopHeaders(
      upstream,
      new Set(["connection", "transfer-encoding"]),
    );

    expect(cleaned.get("connection")).toBeNull();
    expect(cleaned.get("transfer-encoding")).toBeNull();
    expect(cleaned.get("x-request-id")).toBe("req-42");
    expect(cleaned.getSetCookie()).toEqual([
      "GSID=sess-1; Path=/; HttpOnly",
      "ganchrowSessionId=gate-2; Path=/",
    ]);
  });
});
