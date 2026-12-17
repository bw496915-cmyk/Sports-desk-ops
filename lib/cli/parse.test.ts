import { describe, expect, test } from "bun:test";
import {
  CliParseError,
  CliUsageError,
  DENIED_FLAGS,
  cliStatus,
  helpHeader,
  parseCli,
  parseCliArgs,
  requireLimit,
  writeScriptStatus,
} from "./parse.ts";

describe("parseCli", () => {
  test("parses long kebab flags, --no-* booleans, values and --limit", () => {
    const p = parseCli(
      [
        "--dry-run",
        "--no-open",
        "--since",
        "2026-12-01",
        "--limit",
        "25",
        "file.json",
      ],
      {
        valueFlags: ["--since", "--limit"],
        booleanFlags: ["--dry-run", "--open"],
      },
    );
    expect(p.booleans.get("dry-run")).toBe(true);
    expect(p.booleans.get("open")).toBe(false);
    expect(p.values.get("since")).toBe("2026-12-01");
    expect(p.positionals).toEqual(["file.json"]);
    expect(requireLimit(p, { fallback: 50, max: 1000 })).toBe(25);
  });

  test("rejects camelCase and underscore flags", () => {
    expect(() => parseCli(["--dryRun"])).toThrow(CliUsageError);
    expect(() => parseCli(["--dry_run"])).toThrow(CliUsageError);
  });

  test("--help is reserved and --limit is bounded", () => {
    expect(parseCli(["--help"]).help).toBe(true);
    expect(() =>
      requireLimit(parseCli(["--limit", "0"], { valueFlags: ["--limit"] }), {
        max: 1000,
      }),
    ).toThrow(CliUsageError);
    expect(() =>
      requireLimit(parseCli(["--limit", "1001"], { valueFlags: ["--limit"] }), {
        max: 1000,
      }),
    ).toThrow(CliUsageError);
  });

  test("--token and other secret-bearing flags are forbidden", () => {
    expect(() => parseCli(["--token", "abc"])).toThrow(/secret-bearing flag/);
    expect(() => parseCli(["--api-key=abc"])).toThrow(/secret-bearing flag/);
  });

  test("helpHeader documents --help and --limit", () => {
    const h = helpHeader("my-script", "Does a thing");
    expect(h).toContain("[my-script] Does a thing");
    expect(h).toContain("--help");
    expect(h).toContain("--limit <n>");
  });

  test("status writes to stderr only and has the [script] first-line shape", () => {
    const written: string[] = [];
    const original = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      cliStatus("my-script", "loaded 3 rows");
    } finally {
      process.stderr.write = original;
    }
    expect(written.join("")).toBe("[my-script] loaded 3 rows\n");
  });
});

const SPEC = {
  valueFlags: ["--limit", "--input"],
  booleanFlags: ["--json", "--color"],
} as const;

describe("parseCli", () => {
  test("parses kebab values, =values, booleans, negation, and positionals", () => {
    const parsed = parseCli(
      [
        "--limit",
        "25",
        "--input=corpus.jsonl",
        "--json",
        "--no-color",
        "file1",
        "--",
        "--not-a-flag",
      ],
      SPEC,
    );
    expect(parsed.values.get("limit")).toBe("25");
    expect(parsed.values.get("input")).toBe("corpus.jsonl");
    expect(parsed.booleans.get("json")).toBe(true);
    expect(parsed.booleans.get("color")).toBe(false);
    expect(parsed.positionals).toEqual(["file1", "--not-a-flag"]);
    expect(parsed.help).toBe(false);
  });

  test("last value wins; -h/--help set help", () => {
    const parsed = parseCli(["--limit", "1", "--limit=9", "-h"], SPEC);
    expect(parsed.values.get("limit")).toBe("9");
    expect(parsed.help).toBe(true);
  });

  test("unknown, malformed, and short options are usage errors", () => {
    expect(() => parseCli(["--bogus"], SPEC)).toThrow(CliUsageError);
    expect(() => parseCli(["--Bad_Name"], SPEC)).toThrow(CliUsageError);
    expect(() => parseCli(["-x"], SPEC)).toThrow(CliUsageError);
  });

  test("missing values and negated value flags are usage errors", () => {
    expect(() => parseCli(["--limit"], SPEC)).toThrow(CliUsageError);
    expect(() => parseCli(["--limit", "--json"], SPEC)).toThrow(CliUsageError);
    expect(() => parseCli(["--no-limit"], SPEC)).toThrow(CliUsageError);
  });

  test("secret-bearing flags are refused", () => {
    for (const flag of DENIED_FLAGS) {
      expect(() => parseCli([`--${flag}=x`], SPEC)).toThrow(CliUsageError);
    }
  });
});

describe("requireLimit", () => {
  test("falls back when unset and validates bounds when set", () => {
    expect(requireLimit(parseCli([], SPEC), { fallback: 20 })).toBe(20);
    expect(requireLimit(parseCli([], SPEC))).toBeUndefined();
    expect(requireLimit(parseCli(["--limit", "5"], SPEC), { max: 10 })).toBe(5);
    expect(() => requireLimit(parseCli(["--limit", "0"], SPEC))).toThrow(
      CliUsageError,
    );
    expect(() => requireLimit(parseCli(["--limit", "2.5"], SPEC))).toThrow(
      CliUsageError,
    );
    expect(() =>
      requireLimit(parseCli(["--limit", "99"], SPEC), { max: 10 }),
    ).toThrow(CliUsageError);
  });
});
