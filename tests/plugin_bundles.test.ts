/**
 * Every DSH plugin bundle must keep its dependency-free verify-load harness green.
 *
 * The harnesses are the bundles' own smoke tests: they load the Host half with a fake context,
 * assert the frozen tool/slot registrations, and check the manifest, locale keys and client
 * safety rules. None of them needs a running Host, network access or the real repo data, so they
 * belong in the normal `bun test tests/` gate rather than an operator's memory.
 *
 * The harnesses are run with the Bun binary executing this suite: the packages are Bun/Node
 * ESM scripts, and the larger ones (dsh-plugin) import the checkout's TypeScript.
 */
import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";

const ROOT = join(import.meta.dir, "..");
const BUNDLES = readdirSync(ROOT, { withFileTypes: true })
  .filter(
    (entry) => entry.isDirectory() && /^dsh-plugin(?:-|$)/.test(entry.name),
  )
  .map((entry) => entry.name)
  .sort();

const INVARIANT_FILES = [
  "package.json",
  "cordis.patch.yml",
  "verify-load.mjs",
] as const;

const isCI = Boolean(Bun.env.CI);
const VERIFY_LOAD_FIXTURES = "tests/fixtures/verify-load";
const hasEnrichedCustomers = existsSync(
  join(ROOT, "enriched_customers_full.json"),
);
const hasDownlineData = existsSync(join(ROOT, "sportsdesk_downline_data.json"));

describe("DSH plugin bundles", () => {
  test("discovers at least one dsh-plugin* bundle at repository root", () => {
    expect(BUNDLES.length).toBeGreaterThan(0);
  });

  test("check-plugin-boundaries enforces bundle isolation and canonical repo_path_resolve.js parity", () => {
    const script = join(ROOT, "scripts/check-plugin-boundaries.sh");
    const live = spawnSyncBounded(["bash", script, "--root", ROOT], {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(live.exitCode, live.stdout.toString() + live.stderr.toString()).toBe(
      0,
    );

    const canonical = readFileSync(
      join(ROOT, "dsh-plugin/repo_path_resolve.js"),
      "utf8",
    );

    const withFakeRepo = (
      setup: (dir: string) => void,
    ): { exitCode: number; output: string } => {
      const dir = mkdtempSync(join(tmpdir(), "plugin-boundaries-"));
      try {
        mkdirSync(join(dir, "dsh-plugin"), { recursive: true });
        writeFileSync(join(dir, "dsh-plugin/repo_path_resolve.js"), canonical);
        setup(dir);
        const res = spawnSyncBounded(["bash", script, "--root", dir], {
          cwd: ROOT,
          stdout: "pipe",
          stderr: "pipe",
        });
        return {
          exitCode: res.exitCode ?? -1,
          output: res.stdout.toString() + res.stderr.toString(),
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    const drifted = withFakeRepo((dir) => {
      mkdirSync(join(dir, "dsh-plugin-security"), { recursive: true });
      writeFileSync(
        join(dir, "dsh-plugin-security/repo_path_resolve.js"),
        `${canonical}\n// drift\n`,
      );
    });
    expect(drifted.exitCode).toBe(1);
    expect(drifted.output).toContain(
      "drifted repo_path_resolve.js in dsh-plugin-security",
    );

    const extraCopy = withFakeRepo((dir) => {
      mkdirSync(join(dir, "dsh-plugin-new-report"), { recursive: true });
      writeFileSync(
        join(dir, "dsh-plugin-new-report/repo_path_resolve.js"),
        canonical,
      );
    });
    expect(extraCopy.exitCode).toBe(1);
    expect(extraCopy.output).toContain(
      "unlisted repo_path_resolve.js copy in dsh-plugin-new-report",
    );

    const parentEscapeForms = [
      'import { x } from "../lib/shared.js";\nexport { x };\n',
      'import "../shared.js";\n',
      'export const load = () => import("../shared.js");\n',
      'export const shared = require("../shared.js");\n',
    ];
    for (const source of parentEscapeForms) {
      const parentEscape = withFakeRepo((dir) => {
        mkdirSync(join(dir, "dsh-plugin-security"), { recursive: true });
        writeFileSync(join(dir, "dsh-plugin-security/index.js"), source);
      });
      expect(parentEscape.exitCode, source).toBe(1);
      expect(parentEscape.output, source).toContain(
        "parent-escape import in runtime bundle dsh-plugin-security",
      );
    }
  });

  if (BUNDLES.length === 0) {
    throw new Error(
      `No dsh-plugin* directories discovered in ${ROOT}; refusing vacuous pass`,
    );
  }

  for (const bundle of BUNDLES) {
    test(`${bundle} declares required bundle manifest files`, () => {
      const bundleDir = join(ROOT, bundle);
      for (const file of INVARIANT_FILES) {
        expect(
          existsSync(join(bundleDir, file)),
          `${bundle} is missing required ${file}`,
        ).toBe(true);
      }
    });

    // dsh-plugin verify-load against the operator book is optional locally; CI pins fixtures.
    const shouldSkip =
      bundle === "dsh-plugin" && !isCI && !hasEnrichedCustomers;
    const verifyLabel = `${bundle} verify-load passes`;

    test.skipIf(shouldSkip)(
      verifyLabel,
      async () => {
        const liveBetsPath = join(ROOT, "data/live-bets.json");
        const liveBetsBefore = existsSync(liveBetsPath)
          ? await Bun.file(liveBetsPath).text()
          : null;

        const bundleDir = join(ROOT, bundle);
        const harness = join(bundleDir, "verify-load.mjs");
        expect(existsSync(harness), `${bundle} has no verify-load.mjs`).toBe(
          true,
        );

        const child = Bun.spawn([process.execPath, harness], {
          cwd: bundleDir,
          env: {
            ...process.env,
            ...((isCI || !hasDownlineData) && bundle === "dsh-plugin"
              ? { VERIFY_LOAD_FIXTURES }
              : {}),
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        const [stdout, stderr] = await Promise.all([
          child.stdout.text(),
          child.stderr.text(),
        ]);
        const exitCode = await child.exited;
        const report = [stderr.trim(), stdout.trim()]
          .filter((part) => part !== "")
          .join("\n");
        expect(exitCode, `${bundle} verify-load failed:\n${report}`).toBe(0);

        if (isCI && bundle === "dsh-plugin") {
          const liveBetsAfter = existsSync(liveBetsPath)
            ? await Bun.file(liveBetsPath).text()
            : null;
          expect(
            liveBetsAfter,
            "verify-load must not write data/live-bets.json at repo root",
          ).toBe(liveBetsBefore);
        }
      },
      60_000,
    );
  }
});
