#!/usr/bin/env bun
/**
 * One-binary dispatch for the dry-run probe scripts.
 *
 *   bun scripts/dryrun_cli.ts r2 <key...> [--execute]
 *   bun scripts/dryrun_cli.ts extract-118 [--needle=118]
 *   bun scripts/dryrun_cli.ts cdn-diff
 *
 * Every subcommand is dry-run by default; only `r2` has an `--execute` path
 * (the other two read local files only). Compile to a single binary with:
 *
 *   bun build --compile scripts/dryrun_cli.ts --outfile <bin>
 *
 * Exit codes come from the subcommand `main()` (0 ok, 1 failure/drift,
 * 2 usage).
 */

import { main as cdnDiffMain } from "./cdn_diff.ts";
import { main as extract118Main } from "./extract_118.ts";
import { main as r2PullMain } from "./r2_pull.ts";

const USAGE =
  "commands: r2 <key...> | extract-118 | cdn-diff  (dry-run by default; r2 needs --execute to hit R2)";

export async function main(
  argv: readonly string[] = process.argv.slice(2),
): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case "r2":
      return r2PullMain(rest);
    case "extract-118":
      return extract118Main(rest);
    case "cdn-diff":
      return cdnDiffMain(rest);
    case undefined:
    case "--help":
    case "-h":
    case "help":
      console.log(USAGE);
      return 0;
    default:
      console.error(`unknown command: ${command}\n${USAGE}`);
      return 2;
  }
}

if (import.meta.main) {
  process.exit(await main());
}
