#!/usr/bin/env bun
/**
 * @file agent_text_audit.ts
 * @description Inventory agent-facing text and flag duplication with the global contract.
 *
 * The audit is advisory: `tests/agent_context_budget.test.ts` is the gate for the always-loaded
 * `AGENTS.md`. Everything else in `docs/` is on-demand and costs nothing until an agent opens it,
 * so this reports sizes and duplication instead of deleting references wholesale.
 *
 *   bun run agent:context            # table
 *   bun run agent:context --json     # machine-readable
 */

import { Glob } from "bun";
import { existsSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = process.cwd();
const GLOBAL_AGENTS = join(
  Bun.env.HOME ?? "",
  "dotfiles",
  "opencode",
  "AGENTS.md",
);

type Entry = {
  path: string;
  kind: "always" | "skill" | "cursor" | "doc";
  bytes: number;
  lines: number;
};

function classify(rel: string): Entry["kind"] {
  if (rel === "AGENTS.md") return "always";
  if (rel.endsWith("SKILL.md")) return "skill";
  if (rel.startsWith(".cursor")) return "cursor";
  return "doc";
}

const globs = [
  "AGENTS.md",
  "docs/**/*.md",
  "skills/**/SKILL.md",
  ".cursor/**/*.md",
];
const entries: Entry[] = [];
for (const pattern of globs) {
  for (const rel of new Glob(pattern).scanSync({
    cwd: ROOT,
    onlyFiles: true,
  })) {
    if (rel.includes("node_modules/")) continue;
    const file = Bun.file(join(ROOT, rel));
    const text = await file.text();
    entries.push({
      path: rel,
      kind: classify(rel),
      bytes: Buffer.byteLength(text, "utf8"),
      lines: text.split("\n").length,
    });
  }
}

const always = entries.filter((e) => e.kind === "always");
const onDemand = entries.filter((e) => e.kind !== "always");
const totalOnDemand = onDemand.reduce((sum, e) => sum + e.bytes, 0);

function sectionSizes(text: string): Array<{ section: string; bytes: number }> {
  const out: Array<{ section: string; bytes: number }> = [];
  let section = "(preamble)";
  let bytes = 0;
  for (const line of text.split("\n")) {
    if (line.startsWith("## ")) {
      out.push({ section, bytes });
      section = line.slice(3).trim();
      bytes = 0;
    }
    bytes += Buffer.byteLength(`${line}\n`, "utf8");
  }
  out.push({ section, bytes });
  return out;
}

const globalText = existsSync(GLOBAL_AGENTS)
  ? await Bun.file(GLOBAL_AGENTS).text()
  : "";
const globalLines = new Set(
  globalText
    .split("\n")
    .map((line) => line.replace(/^[-*]\s+/, "").trim())
    .filter((line) => line.length >= 40),
);
const agentsText = always[0]
  ? await Bun.file(join(ROOT, always[0].path)).text()
  : "";
const duplicated = agentsText
  .split("\n")
  .map((line) => line.replace(/^[-*]\s+/, "").trim())
  .filter((line) => line.length >= 40 && globalLines.has(line));

const payload = {
  alwaysLoadedBytes: always.reduce((sum, e) => sum + e.bytes, 0),
  onDemandBytes: totalOnDemand,
  onDemandFiles: onDemand.length,
  sections: always[0] ? sectionSizes(agentsText) : [],
  duplicatedGlobalLines: duplicated.length,
  entries: entries.sort((a, b) => b.bytes - a.bytes),
};

if (Bun.argv.includes("--json")) {
  console.log(JSON.stringify(payload, null, 2));
} else {
  console.log(
    `always-loaded: ${payload.alwaysLoadedBytes} B · on-demand: ${totalOnDemand} B in ${onDemand.length} file(s)`,
  );
  for (const entry of entries) {
    console.log(
      `${String(entry.bytes).padStart(8)} B  ${String(entry.lines).padStart(5)} L  ${entry.kind.padEnd(6)}  ${entry.path}`,
    );
  }
  if (payload.sections.length > 0) {
    console.log("\nAGENTS.md sections:");
    for (const s of payload.sections) {
      console.log(`${String(s.bytes).padStart(8)} B  ${s.section}`);
    }
  }
  if (globalText !== "") {
    console.log(
      `\nduplicated global AGENTS.md lines (>=40 chars): ${duplicated.length}`,
    );
    for (const line of duplicated.slice(0, 5)) {
      console.log(`  ${line.slice(0, 100)}`);
    }
  } else {
    console.log(`\nno global AGENTS.md at ${GLOBAL_AGENTS}`);
  }
}
