import { describe, expect, test } from "bun:test";
import {
  CliParseError,
  helpHeader,
  parseCliArgs,
  writeScriptStatus,
} from "./parse.ts";

describe("parseCliArgs", () => {
  test("parses long kebab flags, --no-* booleans, values and --limit", () => {
    const p = parseCliArgs(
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
        valueFlags: ["since"],
        booleanFlags: ["dry-run", "open"],
      },
    );
    expect(p.flags).toEqual({
      "dry-run": true,
      open: false,
      since: "2026-12-01",
      limit: "25",
    });
    expect(p.positional).toEqual(["file.json"]);
    expect(p.limit).toBe(25);
  });

  test("rejects camelCase and underscore flags", () => {
    expect(() => parseCliArgs(["--dryRun"])).toThrow(CliParseError);
    expect(() => parseCliArgs(["--dry_run"])).toThrow(CliParseError);
  });

  test("--help is reserved and --limit is bounded", () => {
    expect(parseCliArgs(["--help"]).help).toBe(true);
    expect(() => parseCliArgs(["--limit", "0"])).toThrow(CliParseError);
    expect(() => parseCliArgs(["--limit", "1001"])).toThrow(CliParseError);
  });

  test("--token flags are forbidden", () => {
    expect(() => parseCliArgs(["--token", "abc"])).toThrow(
      /token flags are forbidden/,
    );
    expect(() => parseCliArgs(["--access-token", "abc"])).toThrow(
      /token flags are forbidden/,
    );
  });

  test("helpHeader always documents --help and --limit", () => {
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
      writeScriptStatus("my-script", "loaded 3 rows");
    } finally {
      process.stderr.write = original;
    }
    expect(written.join("")).toBe("[my-script] loaded 3 rows\n");
  });
});
