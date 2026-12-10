import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function baseCleanEnv(
  overrides: Record<string, string> = {},
): Record<string, string> {
  return {
    PATH: Bun.env.PATH ?? "",
    HOME: Bun.env.HOME ?? "",
    TMPDIR: Bun.env.TMPDIR ?? tmpdir(),
    ...overrides,
  };
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("chrome spawn guard & lazy capability invariants", () => {
  test("capabilities.ts has no module-level await for probeCdp or probeSecretsWrite", () => {
    const src = readFileSync(
      join(REPO_ROOT, "tests/support/capabilities.ts"),
      "utf8",
    );
    const lines = src.split("\n");
    const topLevelAwaitHits: string[] = [];
    let depth = 0;

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      const trimmed = line.trim();
      if (
        depth === 0 &&
        /\bawait\s+(?:probeCdp|probeSecretsWrite)\s*\(/.test(line) &&
        !trimmed.startsWith("//") &&
        !trimmed.startsWith("*")
      ) {
        topLevelAwaitHits.push(`L${i + 1}: ${trimmed}`);
      }
      for (const ch of line) {
        if (ch === "{") depth += 1;
        else if (ch === "}") depth = Math.max(0, depth - 1);
      }
    }

    expect(topLevelAwaitHits).toEqual([]);
  });

  test("isCI and liveChromeAllowed enforce explicit CI or BUN_TEST_LIVE_CHROME opt-in", () => {
    const cases: ReadonlyArray<{
      readonly env: Record<string, string>;
      readonly expected: {
        readonly isCI: boolean;
        readonly liveChromeAllowed: boolean;
      };
    }> = [
      { env: {}, expected: { isCI: false, liveChromeAllowed: false } },
      {
        env: { CI: "true" },
        expected: { isCI: true, liveChromeAllowed: true },
      },
      {
        env: { BUN_TEST_LIVE_CHROME: "1" },
        expected: { isCI: false, liveChromeAllowed: true },
      },
      {
        env: { BUN_TEST_LIVE_CHROME: "0" },
        expected: { isCI: false, liveChromeAllowed: false },
      },
    ];

    for (const entry of cases) {
      const proc = Bun.spawnSync(
        [
          process.execPath,
          "--no-env-file",
          "-e",
          'import { isCI, liveChromeAllowed } from "./tests/support/capabilities.ts"; console.log(JSON.stringify({ isCI, liveChromeAllowed }));',
        ],
        {
          cwd: REPO_ROOT,
          env: baseCleanEnv(entry.env),
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expect(proc.exitCode).toBe(0);
      const parsed: unknown = JSON.parse(proc.stdout.toString().trim());
      expect(parsed).toEqual(entry.expected);
    }
  });

  test("BUN_CHROME_PATH sentinel catches native Chrome spawns and records zero local test spawns", () => {
    const dir = makeTempDir("chrome-spawn-guard-");
    const sentinelPath = join(dir, "chrome-sentinel.sh");
    const logPath = join(dir, "chrome-spawns.log");

    writeFileSync(
      sentinelPath,
      '#!/bin/sh\nprintf "HIT\\n" >> "${CHROME_NATIVE_SPAWN_LOG}"\nexit 1\n',
      "utf8",
    );
    chmodSync(sentinelPath, 0o755);
    writeFileSync(logPath, "", "utf8");

    // Positive control: prove sentinel intercepts native Bun.WebView({ backend: "chrome" })
    const pos = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        'try { const v = new Bun.WebView({ width: 32, height: 32, backend: "chrome" }); try { await v.navigate("http://127.0.0.1:1/"); } catch {} v.close(); } catch {}',
      ],
      {
        cwd: REPO_ROOT,
        env: baseCleanEnv({
          BUN_CHROME_PATH: sentinelPath,
          CHROME_NATIVE_SPAWN_LOG: logPath,
        }),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(pos.exitCode).toBe(0);
    const positiveHits = readFileSync(logPath, "utf8")
      .split("\n")
      .filter((l) => l.length > 0);
    expect(positiveHits.length).toBeGreaterThanOrEqual(1);

    // Negative control: reset log and run gated suites locally -> zero native Chrome spawns
    writeFileSync(logPath, "", "utf8");
    const neg = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "test",
        "--parallel",
        "tests/pty_terminal_cleanup.test.ts",
        "tests/bun_webview_chrome.test.ts",
        "tests/bun_webview_profile_export.test.ts",
        "tests/webview_screenshot.test.ts",
      ],
      {
        cwd: REPO_ROOT,
        env: baseCleanEnv({
          BUN_CHROME_PATH: sentinelPath,
          CHROME_NATIVE_SPAWN_LOG: logPath,
        }),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(neg.exitCode).toBe(0);
    const negativeHits = existsSync(logPath)
      ? readFileSync(logPath, "utf8")
          .split("\n")
          .filter((l) => l.length > 0)
      : [];
    expect(negativeHits).toEqual([]);
  }, 30_000);
});
