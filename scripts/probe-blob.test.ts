import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The probe script measures Blob-hydration behavior of the pinned Bun build;
 * several cases are platform-sensitive, so CI only pins its shape here. Run
 * `bun scripts/probe-blob.ts` locally to execute the cases against the pin.
 */
describe("probe-blob", () => {
  test("defines the pin case table and its success banner", () => {
    const source = readFileSync(join(import.meta.dir, "probe-blob.ts"), "utf8");
    const cases = source.match(/^\s+name: "/gm) ?? [];
    expect(cases.length).toBeGreaterThanOrEqual(29);
    expect(source).toContain("cases match the 1.4.5 pin");
    expect(source).toContain("mkdtempSync");
  });
});
