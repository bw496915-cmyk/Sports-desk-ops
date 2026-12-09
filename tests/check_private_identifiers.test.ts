import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  BASELINE_RELPATH,
  HASHES_RELPATH,
  type IdentifierBaseline,
  type IdentifierHashes,
  PrivateIdentifierScan,
  REMOVED_CATEGORIES,
} from "../scripts/check_private_identifiers.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const SCRIPT = resolve(REPO_ROOT, "scripts/check_private_identifiers.ts");

// Every value below is fake. The "real" side of each scenario is simulated by hashing these.
const FAKE_LOGIN = "ZZFAKE901";
const FAKE_IP = "192.0.2.77";
const FAKE_WALLET = `0x${"ab".repeat(20)}`;
// Routable addresses are assembled at runtime so this file holds no literal the gate would flag.
const ip = (...octets: number[]): string => octets.join(".");

function fakeHashes(): IdentifierHashes {
  const h = PrivateIdentifierScan.sha256;
  return {
    version: 1,
    algorithm: "sha256",
    categories: {
      login: [h(FAKE_LOGIN)],
      office: [h("ZZOFFICE1")],
      master: [h("ZZMASTER1")],
      ipv4: [h(FAKE_IP)],
      wallet: [h(FAKE_WALLET)],
    },
  };
}

const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): void {
  const r = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      ...Bun.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
  if (r.exitCode !== 0)
    throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
}

function fakeRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "private-ids-"));
  scratch.push(dir);
  git(dir, "init", "-q");
  for (const [rel, body] of Object.entries(files))
    writeFileSync(join(dir, rel), body);
  git(dir, "add", "-A");
  writeFileSync(join(dir, "hashes.json"), JSON.stringify(fakeHashes()));
  writeFileSync(
    join(dir, "baseline.json"),
    JSON.stringify({
      version: 1,
      genericAllowlist: ["allowed.txt"],
      removedValues: {},
      genericIpv4: {},
      genericWallet: {},
    } satisfies IdentifierBaseline),
  );
  return dir;
}

function runCheck(dir: string, ...extra: string[]) {
  const r = Bun.spawnSync(
    [
      process.execPath,
      SCRIPT,
      "--root",
      dir,
      "--hashes",
      join(dir, "hashes.json"),
      "--baseline",
      join(dir, "baseline.json"),
      ...extra,
    ],
    { cwd: REPO_ROOT },
  );
  return {
    code: r.exitCode,
    out: r.stdout.toString() + r.stderr.toString(),
  };
}

describe("PrivateIdentifierScan units", () => {
  test("documentation and special-use IPv4 ranges are non-public; routable ones are not", () => {
    for (const reserved of [
      "192.0.2.1",
      "198.51.100.200",
      "203.0.113.9",
      "127.0.0.1",
      "10.1.2.3",
      "172.31.0.1",
      "192.168.1.1",
      "0.0.0.0",
      "255.255.255.0",
      "100.64.0.1",
    ]) {
      expect(PrivateIdentifierScan.isNonPublicIpv4(reserved)).toBe(true);
    }
    for (const routable of [
      ip(8, 8, 8, 8),
      ip(1, 1, 1, 1),
      ip(172, 32, 0, 1),
      ip(203, 0, 114, 1),
      ip(198, 51, 101, 1),
    ]) {
      expect(PrivateIdentifierScan.isNonPublicIpv4(routable)).toBe(false);
    }
  });

  test("zero-padded placeholder wallets are exempt from the generic wallet check", () => {
    expect(
      PrivateIdentifierScan.isPlaceholderWallet(`0x${"0".repeat(39)}1`),
    ).toBe(true);
    expect(PrivateIdentifierScan.isPlaceholderWallet(FAKE_WALLET)).toBe(false);
  });

  test("scanText matches normalized tokens case-insensitively and only as whole tokens", () => {
    const index = PrivateIdentifierScan.digestIndex(fakeHashes());
    const text = [
      `login ${FAKE_LOGIN.toLowerCase()} and "${FAKE_LOGIN}"`,
      `embedded X${FAKE_LOGIN} and ${FAKE_LOGIN}_SUFFIX do not count`,
      `ip ${FAKE_IP} (192.0.2.0/24) wallet ${FAKE_WALLET.toUpperCase().replace("0X", "0x")}`,
      `public ${ip(8, 8, 8, 8)} and placeholder 0x0000000000000000000000000000000000000001`,
    ].join("\n");
    const f = PrivateIdentifierScan.scanText(text, index, new Map(), {
      generic: true,
    });
    expect(f.removed).toEqual({ login: 2, ipv4: 1, wallet: 1 });
    expect(f.removedLines).toEqual([1, 3]);
    expect(f.genericIpv4).toBe(1);
    expect(f.genericWallet).toBe(1);
  });

  test("hashesFromClusters categorizes each value once and stores only digests", () => {
    const hashes = PrivateIdentifierScan.hashesFromClusters({
      version: 1,
      clusters: [
        {
          officeAgentId: "zzoffice1",
          masterAgentId: "ZZMASTER1",
          matchClassification: "PER_OFFICE_IP_MATCH",
          sharedIpOrSubnet: `${FAKE_IP} (192.0.2.0/24 & 10.0.0.0/8)`,
          matchedLoginsInOffice: [FAKE_LOGIN, "ZZOFFICE1"],
          crossOfficeLogins: [
            { loginId: "ZZLOGIN2", officeAgentId: "ZZMASTER1" },
          ],
          bridgedPolymarketWallets: [
            FAKE_WALLET.toUpperCase().replace("0X", "0x"),
          ],
          modeASessionDwellSeconds: 1,
          mfcsCompositeScore: 50,
          activeRotations: [],
          recommendedDeskAction: "",
        },
      ],
    });
    const h = PrivateIdentifierScan.sha256;
    expect(hashes.categories.master).toEqual([h("ZZMASTER1")]);
    expect(hashes.categories.office).toEqual([h("ZZOFFICE1")]);
    expect([...hashes.categories.login].sort()).toEqual(
      [h(FAKE_LOGIN), h("ZZLOGIN2")].sort(),
    );
    // Standard range bases (192.0.2.0, 10.0.0.0) are public constants and are not hashed.
    expect(hashes.categories.ipv4).toEqual([h(FAKE_IP)]);
    expect(hashes.categories.wallet).toEqual([h(FAKE_WALLET)]);
    expect(JSON.stringify(hashes)).not.toContain(FAKE_LOGIN);
    expect(() =>
      PrivateIdentifierScan.hashesFromClusters({ version: 1, clusters: [{}] }),
    ).toThrow(/ERR_OFFICE_CLUSTERS_INVALID/);
  });
});

describe("check_private_identifiers CLI (fake repo)", () => {
  test("fails on a removed value without printing it, then passes once removed", () => {
    const dir = fakeRepo({
      "leak.ts": `export const who = "${FAKE_LOGIN}"; // ${FAKE_IP} ${FAKE_WALLET}\n`,
      "clean.ts": "export const ok = 1;\n",
    });
    const failed = runCheck(dir, "--verbose");
    expect(failed.code).toBe(1);
    expect(failed.out).toContain("leak.ts [login] 1 > baseline 0 lines 1");
    expect(failed.out).toContain("leak.ts [ipv4] 1 > baseline 0");
    expect(failed.out).toContain("leak.ts [wallet] 1 > baseline 0");
    for (const secret of [FAKE_LOGIN, FAKE_IP, FAKE_WALLET]) {
      expect(failed.out).not.toContain(secret);
      expect(failed.out.toUpperCase()).not.toContain(secret.toUpperCase());
    }

    writeFileSync(
      join(dir, "leak.ts"),
      'export const who = "EXAMPLE1"; // 198.51.100.1\n',
    );
    const passed = runCheck(dir);
    expect(passed.code).toBe(0);
    expect(passed.out).toContain("check:private-identifiers: ok");
  });

  test("generic checks flag routable IPv4 and real-shaped wallets outside the allowlist", () => {
    const dir = fakeRepo({
      "net.ts": `const dns = "${ip(8, 8, 8, 8)}"; const doc = "203.0.113.5"; const w = "${`0x${"cd".repeat(20)}`}";\n`,
      "allowed.txt": `${ip(9, 9, 9, 9)}\n`,
    });
    const r = runCheck(dir);
    expect(r.code).toBe(1);
    expect(r.out).toContain("net.ts [genericIpv4] 1 > baseline 0");
    expect(r.out).toContain("net.ts [genericWallet] 1 > baseline 0");
    expect(r.out).not.toContain("allowed.txt");
    expect(r.out).not.toContain(ip(8, 8, 8, 8));
  });

  test("baseline ratchet: pre-existing hits pass, growth fails, shrinkage is reported", () => {
    const dir = fakeRepo({
      "old.ts": `"${FAKE_LOGIN}"\n"${ip(8, 8, 4, 4)}"\n`,
    });
    expect(runCheck(dir, "--write-baseline").code).toBe(0);
    const baseline = JSON.parse(
      readFileSync(join(dir, "baseline.json"), "utf8"),
    ) as IdentifierBaseline;
    expect(baseline.removedValues).toEqual({ "old.ts": { login: 1 } });
    expect(baseline.genericIpv4).toEqual({ "old.ts": 1 });
    expect(JSON.stringify(baseline)).not.toContain(FAKE_LOGIN);
    expect(runCheck(dir).code).toBe(0);

    writeFileSync(join(dir, "old.ts"), `"${FAKE_LOGIN}" "${FAKE_LOGIN}"\n`);
    const grown = runCheck(dir);
    expect(grown.code).toBe(1);
    expect(grown.out).toContain("old.ts [login] 2 > baseline 1");

    writeFileSync(join(dir, "old.ts"), "clean\n");
    const shrunk = runCheck(dir);
    expect(shrunk.code).toBe(0);
    expect(shrunk.out).toContain("can shrink");
  });

  test("a path name carrying a removed value is counted and baselined only by digest", () => {
    const leakyName = `account-${FAKE_LOGIN.toLowerCase()}.json`;
    const dir = fakeRepo({ [leakyName]: "{}\n" });
    const failed = runCheck(dir);
    expect(failed.code).toBe(1);
    expect(failed.out).toContain(
      `sha256:${PrivateIdentifierScan.sha256(leakyName)} [login] 1 > baseline 0`,
    );
    expect(failed.out.toUpperCase()).not.toContain(FAKE_LOGIN);

    expect(runCheck(dir, "--write-baseline").code).toBe(0);
    const raw = readFileSync(join(dir, "baseline.json"), "utf8");
    expect(raw.toUpperCase()).not.toContain(FAKE_LOGIN);
    expect(JSON.parse(raw).removedValues).toEqual({
      [`sha256:${PrivateIdentifierScan.sha256(leakyName)}`]: { login: 1 },
    });
    expect(runCheck(dir).code).toBe(0);
  });

  test("baseline keys that are not tracked paths cannot carry a removed value", () => {
    const dir = fakeRepo({ "a.ts": "ok\n" });
    writeFileSync(
      join(dir, "baseline.json"),
      JSON.stringify({
        version: 1,
        genericAllowlist: [],
        removedValues: { [`gone/${FAKE_LOGIN}.ts`]: { login: 1 } },
        genericIpv4: {},
        genericWallet: {},
      }),
    );
    const r = runCheck(dir);
    expect(r.code).toBe(1);
    expect(r.out).toContain("keys that are not tracked paths");
  });

  test("a new tracked file carrying a baselined value elsewhere still fails", () => {
    const dir = fakeRepo({ "old.ts": `"${FAKE_LOGIN}"\n` });
    expect(runCheck(dir, "--write-baseline").code).toBe(0);
    writeFileSync(join(dir, "new.ts"), `"${FAKE_LOGIN.toLowerCase()}"\n`);
    git(dir, "add", "new.ts");
    const r = runCheck(dir);
    expect(r.code).toBe(1);
    expect(r.out).toContain("new.ts [login] 1 > baseline 0");
  });
});

describe("committed hash list and baseline", () => {
  const hashes = JSON.parse(
    readFileSync(resolve(REPO_ROOT, HASHES_RELPATH), "utf8"),
  ) as IdentifierHashes;
  const baseline = JSON.parse(
    readFileSync(resolve(REPO_ROOT, BASELINE_RELPATH), "utf8"),
  ) as IdentifierBaseline;

  test("hash list holds only sha256 digests, one category per digest", () => {
    expect(hashes.algorithm).toBe("sha256");
    const all: string[] = [];
    for (const c of REMOVED_CATEGORIES) {
      expect(hashes.categories[c].length).toBeGreaterThan(0);
      for (const d of hashes.categories[c]) expect(d).toMatch(/^[0-9a-f]{64}$/);
      all.push(...hashes.categories[c]);
    }
    expect(new Set(all).size).toBe(all.length);
  });

  test("the loader, its tests, and the fake example are never baselined", () => {
    for (const p of [
      "lib/office_cluster_registry.ts",
      "config/private/office_clusters.example.json",
      "tests/office_cluster_registry.test.ts",
      "tests/check_private_identifiers.test.ts",
      "scripts/check_private_identifiers.ts",
    ]) {
      expect(baseline.removedValues[p]).toBeUndefined();
      expect(baseline.genericIpv4[p]).toBeUndefined();
      expect(baseline.genericWallet[p]).toBeUndefined();
    }
  });

  test("the cluster bridge keeps only its runtime master-agent default", () => {
    expect(
      baseline.removedValues["lib/bet_ticker_ip_tracker_bridge.ts"],
    ).toEqual({ master: 2 });
    expect(
      baseline.removedValues["tests/bet_ticker_ip_tracker_bridge.test.ts"],
    ).toBeUndefined();
  });

  test("the repository passes its committed baseline", () => {
    const r = Bun.spawnSync([process.execPath, SCRIPT], { cwd: REPO_ROOT });
    expect(r.stderr.toString()).toBe("");
    expect(r.exitCode).toBe(0);
  });
});
