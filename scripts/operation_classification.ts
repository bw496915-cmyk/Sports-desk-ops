#!/usr/bin/env bun
/**
 * Per-endpoint F402 operation classification.
 *
 * For every operation the desk knows about: is it in the probe catalog, does the catalog call it a
 * read, is it unconfirmed or deferred, may the capture applier admit a capture of it as evidence,
 * and what evidence tier does the ledger give it.
 *
 *   bun run scripts/operation_classification.ts
 *   bun run scripts/operation_classification.ts --json | jq '.rows[] | select(.replayable | not)'
 *
 * Exit: 0 report printed · 2 bad flag.
 */
import { PROBE_OPS } from "../lib/f402_probe.ts";
import { EVIDENCE_LEDGER_PATH } from "../lib/repo_paths.ts";
import { MUTATION_OPERATIONS, READ_ONLY_OPERATIONS } from "./apply_captures.ts";

const USAGE = `usage: scripts/operation_classification.ts [--json]

Options:
  --json       Emit JSON rows instead of the markdown table
  -h, --help   This text

Examples:
  bun run scripts/operation_classification.ts
  bun run scripts/operation_classification.ts --json > /tmp/ops.json
  bun run scripts/operation_classification.ts --json | jq '.counts'
`;

const args = Bun.argv.slice(2);
if (args.includes("-h") || args.includes("--help")) {
  process.stdout.write(USAGE);
  process.exit(0);
}
if (args.some((arg) => arg !== "--json")) {
  console.error(
    `error: unknown flag "${args.find((arg) => arg !== "--json")}"\n\n${USAGE}`,
  );
  process.exit(2);
}

interface LedgerOperation {
  readonly path?: string;
  readonly tier?: string;
  readonly capturedResponse?: boolean;
}

const ledger = (await Bun.file(EVIDENCE_LEDGER_PATH)
  .json()
  .catch(() => ({ operations: [] as LedgerOperation[] }))) as {
  operations?: readonly LedgerOperation[];
};
const evidence = new Map<string, { tier: string; captured: boolean }>();
for (const op of ledger.operations ?? []) {
  const name = String(op.path ?? "")
    .split("/")
    .filter(Boolean)
    .at(-1);
  if (name)
    evidence.set(name, {
      tier: op.tier ?? "-",
      captured: op.capturedResponse === true,
    });
}

const catalog = new Map(PROBE_OPS.map((op) => [op.operation, op]));
// Widened: these are `as const` literal unions, and the report asks membership for arbitrary names.
const readOnlyList: readonly string[] = READ_ONLY_OPERATIONS;
const mutationList: readonly string[] = MUTATION_OPERATIONS;
const names = new Set<string>([
  ...readOnlyList,
  ...mutationList,
  ...PROBE_OPS.map((op) => op.operation),
]);
// Ledger rows whose basename is not a classified operation (static assets, route aliases) are
// endpoints the classification has no opinion about; report them separately instead of guessing.
const unclassified = [...evidence.keys()]
  .filter((name) => !names.has(name))
  .sort();

interface Row {
  readonly operation: string;
  readonly catalogued: boolean;
  readonly readOnly: boolean | null;
  readonly unconfirmed: boolean;
  readonly deferred: boolean;
  readonly replayable: boolean;
  readonly namedMutation: boolean;
  readonly tier: string;
  readonly captured: boolean;
  readonly verdict: string;
}

const rows: Row[] = [...names].sort().map((name) => {
  const op = catalog.get(name);
  const ev = evidence.get(name);
  const replayable = readOnlyList.includes(name);
  const namedMutation = mutationList.includes(name);
  const verdict = replayable
    ? "replayable"
    : op?.readOnly === false || namedMutation
      ? "refused: mutation"
      : op
        ? "refused: not allowlisted"
        : "refused: unknown operation";
  return {
    operation: name,
    catalogued: op !== undefined,
    readOnly: op ? op.readOnly : null,
    unconfirmed: op?.unconfirmed === true,
    deferred: op?.deferred === true,
    replayable,
    namedMutation,
    tier: ev?.tier ?? "-",
    captured: ev?.captured ?? false,
    verdict,
  };
});

function countBy(list: readonly Row[]): Record<string, number> {
  return list.reduce<Record<string, number>>((acc, row) => {
    acc[row.verdict] = (acc[row.verdict] ?? 0) + 1;
    return acc;
  }, {});
}

const counts = countBy(rows);

if (args.includes("--json")) {
  console.log(
    JSON.stringify(
      { generatedAt: new Date().toISOString(), counts, unclassified, rows },
      null,
      2,
    ),
  );
  process.exit(0);
}

const lines: string[] = [
  "# F402 operation classification (per endpoint)",
  "",
  `Generated ${new Date().toISOString()} — ${rows.length} operations.`,
  "",
  "| verdict | count |",
  "| --- | --- |",
  ...Object.entries(counts)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([verdict, count]) => `| ${verdict} | ${count} |`),
  "",
  `Unclassified ledger endpoints: ${unclassified.length}${unclassified.length > 0 ? ` (${unclassified.join(", ")})` : ""}`,
  "",
  "## Rows",
  "",
  "| operation | tier | captured | catalogued | readOnly | unconfirmed | deferred | replayable | verdict |",
  "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ...rows.map(
    (row) =>
      `| ${row.operation} | ${row.tier} | ${row.captured ? "yes" : "no"} | ${row.catalogued ? "yes" : "no"} | ${
        row.readOnly === null ? "—" : String(row.readOnly)
      } | ${row.unconfirmed ? "yes" : "no"} | ${row.deferred ? "yes" : "no"} | ${row.replayable ? "yes" : "no"} | ${row.verdict} |`,
  ),
  "",
];
console.log(lines.join("\n"));
