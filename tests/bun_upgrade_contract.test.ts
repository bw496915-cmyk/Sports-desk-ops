/**
 * `bun upgrade` on the feedback page.
 *
 * This shell defaults `BUN_OPTIONS` to `--bun`, which is
 * https://github.com/oven-sh/bun/issues/20347. The test must not upgrade
 * the pinned binary.
 *
 * // @bun-behavior: bun-upgrade
 */
import { describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

type Channel = "stable" | "canary";

type EnvChoice =
  | { readonly kind: "clean" }
  | { readonly kind: "options"; readonly value: string }
  | { readonly kind: "copy"; readonly install: string };

const canary = join(homedir(), ".local/bin/bun-canary");
const rejected = "does not take package names";

function channelHelp(channel: Channel): {
  readonly bin: string;
  readonly offers: string;
} {
  switch (channel) {
    case "stable":
      return { bin: process.execPath, offers: "bun upgrade --canary" };
    case "canary":
      return { bin: canary, offers: "bun upgrade --stable" };
    default: {
      const absurd: never = channel;
      return absurd;
    }
  }
}

function baseEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string" && key !== "BUN_OPTIONS") out[key] = value;
  }
  return out;
}

function applyEnv(choice: EnvChoice): Record<string, string> {
  const out = baseEnv();
  switch (choice.kind) {
    case "clean":
      return out;
    case "options":
      out.BUN_OPTIONS = choice.value;
      return out;
    case "copy":
      out.BUN_INSTALL = choice.install;
      out.HOME = join(choice.install, "home");
      return out;
    default: {
      const absurd: never = choice;
      return absurd;
    }
  }
}

/** The first option token is consumed. Later tokens stay in the suggested command. */
function upgradeNote(value: string): string {
  const rest = value.split(" ").slice(1).join(" ");
  const kept = rest === "" ? "" : ` ${rest}`;
  return `Use \`bun update${kept} upgrade\` instead`;
}

function run(
  bin: string,
  args: readonly string[],
  choice: EnvChoice = { kind: "clean" },
) {
  const result = Bun.spawnSync([bin, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: applyEnv(choice),
  });
  if (result.exitCode === null) {
    throw new Error(`${bin} ${args.join(" ")} did not exit`);
  }
  return {
    code: result.exitCode,
    out: result.stdout.toString(),
    err: result.stderr.toString(),
  };
}

describe("bun upgrade", () => {
  test("help text is split by channel", () => {
    expect(existsSync(canary), canary).toBe(true);
    for (const channel of ["stable", "canary"] as const) {
      const help = channelHelp(channel);
      const other = channelHelp(channel === "stable" ? "canary" : "stable");
      const text = run(help.bin, ["upgrade", "--help"]);
      expect(text.code, channel).toBe(0);
      expect(text.out, channel).toContain(help.offers);
      expect(text.out, channel).not.toContain(other.offers);
      const gone = run(help.bin, ["feedback"]);
      expect(gone.code, channel).toBe(1);
      expect(gone.err, channel).toContain('Script not found "feedback"');
      expect(run(help.bin, ["--help"]).out, channel).not.toContain("feedback");
    }
  });

  test("a set BUN_OPTIONS rejects upgrade and leaves the revision", () => {
    const before = run(process.execPath, ["--revision"]).out.trim();
    for (const value of [
      "--bun",
      "--smol",
      "--silent",
      "--no-env-file",
      "--bun --smol",
    ]) {
      const result = run(process.execPath, ["upgrade"], {
        kind: "options",
        value,
      });
      expect(result.code, value).not.toBe(0);
      expect(result.err, value).toContain(upgradeNote(value));
    }
    expect(run(process.execPath, ["--bun", "upgrade"]).err).toContain(rejected);
    expect(run(process.execPath, ["--revision"]).out.trim()).toBe(before);
  });

  test("with BUN_OPTIONS unset, upgrade and --stable see the current stable", () => {
    const before = run(process.execPath, ["--revision"]).out.trim();
    const install = join(tmpdir(), `bun-upgrade-${Date.now()}`);
    const copy = join(install, "bin/bun");
    mkdirSync(join(install, "bin"), { recursive: true });
    mkdirSync(join(install, "home"), { recursive: true });
    copyFileSync(process.execPath, copy);
    chmodSync(copy, 0o755);
    const choice = { kind: "copy", install } as const;
    for (const args of [["upgrade"], ["upgrade", "--stable"]] as const) {
      const result = run(copy, args, choice);
      expect(result.code, args.join(" ")).toBe(0);
      expect(result.err, args.join(" ")).toMatch(
        /already on the latest version of Bun \(which is v\d+\.\d+\.\d+\)|Upgraded\./,
      );
    }
    expect(run(copy, ["upgrade", "1.4.5"], choice).err).toContain(rejected);
    expect(run(process.execPath, ["--revision"]).out.trim()).toBe(before);
  });
});
