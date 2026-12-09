import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  DEFAULT_OFFICE_CLUSTERS_RELPATH,
  EXAMPLE_OFFICE_CLUSTERS_RELPATH,
  OFFICE_CLUSTERS_PATH_ENV,
  OfficeClusterRegistry,
  OfficeClusterRegistryError,
} from "../lib/office_cluster_registry.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const EXAMPLE_PATH = resolve(REPO_ROOT, EXAMPLE_OFFICE_CLUSTERS_RELPATH);
const DOC_IPV4 = /^(?:192\.0\.2|198\.51\.100|203\.0\.113)\.\d{1,3}$/;

const scratch: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "office-clusters-"));
  scratch.push(dir);
  return dir;
}

afterEach(() => {
  OfficeClusterRegistry.resetWarningForTests();
  for (const dir of scratch.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

describe("OfficeClusterRegistry", () => {
  test("the tracked example validates and holds only placeholder identifiers", () => {
    const result = OfficeClusterRegistry.load({ path: EXAMPLE_PATH });
    expect(result.found).toBe(true);
    expect(result.clusters.length).toBeGreaterThan(0);
    for (const c of result.clusters) {
      for (const id of [
        c.officeAgentId,
        c.masterAgentId,
        ...c.matchedLoginsInOffice,
        ...c.crossOfficeLogins.flatMap((x) => [x.loginId, x.officeAgentId]),
      ]) {
        expect(id).toMatch(/^EX(?:AMPLE|OFFICE|MASTER)\d+$/);
      }
      for (const ip of c.sharedIpOrSubnet.match(/\d+\.\d+\.\d+\.\d+/g) ?? []) {
        expect(ip).toMatch(DOC_IPV4);
      }
      for (const w of c.bridgedPolymarketWallets) {
        expect(w).toMatch(/^0x0+[1-9]\d*$/);
      }
    }
  });

  test("returns the file's clusters unchanged (consumer parity)", () => {
    const doc = JSON.parse(readFileSync(EXAMPLE_PATH, "utf8"));
    const result = OfficeClusterRegistry.load({ path: EXAMPLE_PATH });
    expect(JSON.parse(JSON.stringify(result.clusters))).toEqual(doc.clusters);
    expect(Object.isFrozen(result.clusters)).toBe(true);
  });

  test("resolves explicit path > OFFICE_CLUSTERS_PATH > default", () => {
    expect(OfficeClusterRegistry.resolvePath({ env: {} })).toEqual({
      path: resolve(REPO_ROOT, DEFAULT_OFFICE_CLUSTERS_RELPATH),
      source: "default",
    });
    expect(
      OfficeClusterRegistry.resolvePath({
        env: { [OFFICE_CLUSTERS_PATH_ENV]: "/home/operator/clusters.json" },
      }),
    ).toEqual({ path: "/home/operator/clusters.json", source: "env" });
    expect(
      OfficeClusterRegistry.resolvePath({
        env: { [OFFICE_CLUSTERS_PATH_ENV]: "config/private/other.json" },
      }).path,
    ).toBe(resolve(REPO_ROOT, "config/private/other.json"));
    expect(
      OfficeClusterRegistry.resolvePath({
        path: "/home/someone/explicit.json",
        env: { [OFFICE_CLUSTERS_PATH_ENV]: "/home/operator/clusters.json" },
      }),
    ).toEqual({ path: "/home/someone/explicit.json", source: "explicit" });
  });

  test("a missing file yields an empty registry and exactly one warning per process", () => {
    const warnings: string[] = [];
    const missing = join(tempDir(), "absent.json");
    const warn = (m: string) => warnings.push(m);
    const first = OfficeClusterRegistry.load({ path: missing, warn });
    const second = OfficeClusterRegistry.load({ path: missing, warn });
    expect(first.found).toBe(false);
    expect(first.clusters).toEqual([]);
    expect(second.clusters).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("[office-clusters] WARN");
    expect(warnings[0]).toContain("EMPTY");
    expect(warnings[0]).toContain(OFFICE_CLUSTERS_PATH_ENV);
  });

  test("a malformed file fails closed with a named error code", () => {
    const dir = tempDir();
    const bad = join(dir, "bad.json");
    writeFileSync(
      bad,
      JSON.stringify({
        version: 1,
        clusters: [{ officeAgentId: "EXOFFICE1" }],
      }),
    );
    expect(() => OfficeClusterRegistry.load({ path: bad })).toThrow(
      OfficeClusterRegistryError,
    );
    try {
      OfficeClusterRegistry.load({ path: bad });
    } catch (error) {
      expect((error as OfficeClusterRegistryError).code).toBe(
        "ERR_OFFICE_CLUSTERS_INVALID",
      );
    }

    const unknownKey = join(dir, "unknown.json");
    const doc = JSON.parse(readFileSync(EXAMPLE_PATH, "utf8"));
    doc.clusters[0].extraField = true;
    writeFileSync(unknownKey, JSON.stringify(doc));
    expect(() => OfficeClusterRegistry.load({ path: unknownKey })).toThrow(
      /ERR_OFFICE_CLUSTERS_INVALID/,
    );

    const notJson = join(dir, "syntax.json");
    writeFileSync(notJson, "{ not json");
    expect(() => OfficeClusterRegistry.load({ path: notJson })).toThrow(
      /ERR_OFFICE_CLUSTERS_INVALID/,
    );

    const asDir = join(dir, "dir.json");
    mkdirSync(asDir);
    expect(() => OfficeClusterRegistry.load({ path: asDir })).toThrow(
      /ERR_OFFICE_CLUSTERS_UNREADABLE/,
    );
  });

  test("importing the bridge without a registry warns once on stderr and exports no clusters", () => {
    const missing = join(tempDir(), "absent.json");
    const proc = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        'const m = await import("./lib/bet_ticker_ip_tracker_bridge.ts"); console.log(m.PER_OFFICE_IP_TRACKER_CLUSTERS.length, m.lookupIpTrackerMatchForBetTicker("EXAMPLE1") === undefined);',
      ],
      {
        cwd: REPO_ROOT,
        env: { ...Bun.env, [OFFICE_CLUSTERS_PATH_ENV]: missing },
      },
    );
    expect(proc.exitCode).toBe(0);
    expect(proc.stdout.toString().trim()).toBe("0 true");
    const warnLines = proc.stderr
      .toString()
      .split("\n")
      .filter((l) => l.includes("[office-clusters] WARN"));
    expect(warnLines).toHaveLength(1);
  });

  test("the real registry path is gitignored and the example is tracked", () => {
    const ignored = Bun.spawnSync(
      ["git", "check-ignore", "-q", DEFAULT_OFFICE_CLUSTERS_RELPATH],
      {
        cwd: REPO_ROOT,
      },
    );
    expect(ignored.exitCode).toBe(0);
    const example = Bun.spawnSync(
      ["git", "check-ignore", "-q", EXAMPLE_OFFICE_CLUSTERS_RELPATH],
      {
        cwd: REPO_ROOT,
      },
    );
    expect(example.exitCode).toBe(1);
  });
});
