import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  flattenR2Key,
  isExecuteMode,
  parseDryRunMode,
  planStep,
  positionalArgs,
} from "../lib/dry_run_plan.ts";
import {
  asCdnManifest,
  diffCdnManifests,
  hasDrift,
} from "../scripts/cdn_diff.ts";
import {
  asAgentIndex,
  asAgentTree,
  findMatches,
  parentChain,
  summarizeRollup,
} from "../scripts/extract_118.ts";
import { main as r2PullMain, pullKeys } from "../scripts/r2_pull.ts";

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(process.cwd(), ".dryrun-test-"));
  tempDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe("dry-run mode parsing", () => {
  test("dry by default; --execute opts in; --dry-run wins", () => {
    expect(parseDryRunMode([])).toBe("dry");
    expect(parseDryRunMode(["key.json"])).toBe("dry");
    expect(parseDryRunMode(["--execute"])).toBe("execute");
    expect(isExecuteMode(["--execute"])).toBe(true);
    expect(parseDryRunMode(["--execute", "--dry-run"])).toBe("dry");
  });

  test("planStep returns true (skip) in dry mode and logs the plan", () => {
    const lines: string[] = [];
    const skip = planStep("dry", "r2.get", { key: "a/b.json" }, (l) =>
      lines.push(l),
    );
    expect(skip).toBe(true);
    expect(lines).toEqual(['[dry] r2.get {"key":"a/b.json"}']);
    expect(planStep("execute", "r2.get", { key: "a/b.json" }, () => {})).toBe(
      false,
    );
  });

  test("positionalArgs drops flags", () => {
    expect(
      positionalArgs(["a.json", "--execute", "--dir=x", "b.json"]),
    ).toEqual(["a.json", "b.json"]);
  });
});

describe("flattenR2Key", () => {
  test("flattens slashes and rejects escapes", () => {
    expect(flattenR2Key("f402-bet-ticker/latest.json")).toBe(
      "f402-bet-ticker__latest.json",
    );
    expect(() => flattenR2Key("../evil")).toThrow();
    expect(() => flattenR2Key("/abs/key")).toThrow();
    expect(() => flattenR2Key("a\\b")).toThrow();
    expect(() => flattenR2Key("")).toThrow();
  });
});

describe("r2_pull dry-run never fetches", () => {
  test("dry main exits 0 without calling the fetcher", async () => {
    let called = false;
    const lines: string[] = [];
    const code = await r2PullMain(["f402-bet-ticker/latest.json"], {
      log: (l) => lines.push(l),
      fetchBytes: async () => {
        called = true;
        return new Uint8Array([1]);
      },
    });
    expect(code).toBe(0);
    expect(called).toBe(false);
    expect(lines.some((l) => l.startsWith("[dry] r2.get"))).toBe(true);
  });

  test("no keys is usage (2) in both modes", async () => {
    const quiet = { log: () => {}, errorLog: () => {} };
    expect(await r2PullMain([], quiet)).toBe(2);
    expect(await r2PullMain(["--execute"], quiet)).toBe(2);
  });
});

describe("r2_pull execute path with a fake fetcher", () => {
  test("pulled vs missing vs empty vs invalid are distinct statuses", async () => {
    const dir = tempDir();
    const bodies = new Map<string, Uint8Array | null>([
      ["a/latest.json", new TextEncoder().encode('{"ok":true}')],
      ["gone/latest.json", null],
      ["empty/latest.json", new Uint8Array(0)],
    ]);
    const results = await pullKeys(
      ["a/latest.json", "gone/latest.json", "empty/latest.json", "../evil"],
      { fetchBytes: async (key) => bodies.get(key) ?? null, log: () => {} },
      dir,
    );
    expect(results.map((r) => [r.key, r.status])).toEqual([
      ["a/latest.json", "pulled"],
      ["gone/latest.json", "missing"],
      ["empty/latest.json", "empty"],
      ["../evil", "failed"],
    ]);
    const pulled = results[0];
    expect(pulled?.bytes).toBe(11);
    expect(pulled?.sha256).toBe(
      new Bun.CryptoHasher("sha256")
        .update(new TextEncoder().encode('{"ok":true}'))
        .digest("hex"),
    );
    expect(await Bun.file(join(dir, "a__latest.json")).text()).toBe(
      '{"ok":true}',
    );
    // missing/empty/invalid cache nothing
    expect(existsSync(join(dir, "gone__latest.json"))).toBe(false);
    expect(existsSync(join(dir, "empty__latest.json"))).toBe(false);
  });

  test("execute main returns 1 when any key is missing", async () => {
    const dir = tempDir();
    const code = await r2PullMain(
      ["gone/latest.json", "--execute", `--dir=${dir}`],
      { log: () => {}, fetchBytes: async () => null },
    );
    expect(code).toBe(1);
  });
});

const treeDoc = {
  schemaVersion: 1,
  source: "fixture",
  agentCount: 5,
  roots: ["ROOTA", "ROOTB"],
  collisions: [],
  nodes: {
    ROOTA: { l: 0, p: null, t: "M" },
    MID118: { l: 1, p: "ROOTA", t: "A" },
    LEAF118X: { l: 2, p: "MID118", t: "A" },
    ROOTB: { l: 0, p: null, t: "M" },
    OTHER: { l: 1, p: "ROOTB", t: "A" },
  },
};
const indexDoc = {
  schemaVersion: 1,
  source: "fixture",
  agentCount: 3,
  agents: {
    MID118: { i: "MID118", l: 1, t: "A", s: 1 },
    LEAF118X: { i: "LEAF118X", l: 2, t: "A", s: 2 },
    OTHER: { i: "OTHER", l: 1, t: "A", s: 3 },
  },
};

describe("extract-118 rollup", () => {
  test("both 118 codes under one root is model A", () => {
    const tree = asAgentTree(treeDoc);
    const index = asAgentIndex(indexDoc);
    const matches = findMatches(index, "118");
    expect(matches).toEqual(["MID118", "LEAF118X"]);
    expect(parentChain(tree, "LEAF118X").chain).toEqual([
      "LEAF118X",
      "MID118",
      "ROOTA",
    ]);
    const summary = summarizeRollup(tree, matches, "118");
    expect(summary.roots).toEqual({ ROOTA: 2 });
    expect(summary.model).toBe("A");
  });

  test("a match under a second root is model B", () => {
    const tree = asAgentTree({
      ...treeDoc,
      nodes: { ...treeDoc.nodes, OTHER118: { l: 1, p: "ROOTB", t: "A" } },
    });
    const summary = summarizeRollup(tree, ["MID118", "OTHER118"], "118");
    expect(summary.roots).toEqual({ ROOTA: 1, ROOTB: 1 });
    expect(summary.model).toBe("B");
  });

  test("orphans and cycles are indeterminate, never a guessed root", () => {
    const tree = asAgentTree({
      ...treeDoc,
      nodes: {
        ...treeDoc.nodes,
        ORPH118: { l: 1, p: "GHOST", t: "A" },
        CYC118A: { l: 1, p: "CYC118B", t: "A" },
        CYC118B: { l: 1, p: "CYC118A", t: "A" },
      },
    });
    const summary = summarizeRollup(tree, ["ORPH118", "CYC118A"], "118");
    expect(summary.orphans).toEqual(["ORPH118"]);
    expect(summary.cycles).toEqual(["CYC118A"]);
    expect(summary.model).toBe("indeterminate");
  });

  test("malformed documents fail at the boundary", () => {
    expect(() => asAgentTree({ nodes: [] })).toThrow();
    expect(() => asAgentTree({ nodes: { A: { p: 42 } } })).toThrow();
    expect(() => asAgentIndex({ agents: [] })).toThrow();
  });
});

describe("cdn-diff", () => {
  const pinned = asCdnManifest(
    {
      vendorVersion: "1.0.287",
      assets: {
        "https://cdn.example/a.js": { sha256: "aaaa", bytes: 100 },
        "https://cdn.example/b.js": { sha256: "bbbb", bytes: 200 },
      },
    },
    "pinned",
  );

  test("diffs on sha256: changed/missing/added, bytes delta from `bytes`", () => {
    const live = asCdnManifest(
      {
        vendorVersion: "1.0.999",
        assets: {
          "https://cdn.example/a.js": { sha256: "cccc", size: 130 },
          "https://cdn.example/c.js": { sha256: "dddd", bytes: 5 },
        },
      },
      "live",
    );
    const drift = diffCdnManifests(pinned, live);
    expect(drift.changed).toEqual([
      {
        url: "https://cdn.example/a.js",
        from: "aaaa",
        to: "cccc",
        bytesDelta: 30,
      },
    ]);
    expect(drift.missing).toEqual(["https://cdn.example/b.js"]);
    expect(drift.added).toEqual(["https://cdn.example/c.js"]);
    expect(hasDrift(drift)).toBe(true);
  });

  test("a different version label with identical hashes is not drift", () => {
    const live = asCdnManifest(
      {
        vendorVersion: "1.0.291",
        assets: {
          "https://cdn.example/a.js": { sha256: "aaaa", bytes: 100 },
          "https://cdn.example/b.js": { sha256: "bbbb", bytes: 200 },
        },
      },
      "live",
    );
    const drift = diffCdnManifests(pinned, live);
    expect(drift.unchanged).toBe(2);
    expect(hasDrift(drift)).toBe(false);
    expect(drift.vendorVersion).toEqual({ pinned: "1.0.287", live: "1.0.291" });
  });

  test("an asset without a string sha256 fails closed", () => {
    expect(() =>
      asCdnManifest({ assets: { u: { bytes: 3 } } }, "live"),
    ).toThrow();
  });
});

describe("dry-run subprocess smoke", () => {
  test("r2_pull without --execute prints the plan and writes nothing", () => {
    const dir = tempDir();
    const run = Bun.spawnSync({
      cmd: [
        process.execPath,
        "scripts/r2_pull.ts",
        "f402-bet-ticker/latest.json",
        `--dir=${dir}`,
      ],
      cwd: process.cwd(),
    });
    expect(run.exitCode).toBe(0);
    expect(run.stdout.toString()).toContain("[dry] r2.get");
    expect(existsSync(join(dir, "f402-bet-ticker__latest.json"))).toBe(false);
  });
});
