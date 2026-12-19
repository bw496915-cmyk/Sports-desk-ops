import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildIncidentManifest,
  countNonEmptyLines,
  DEFAULT_AUDIT_LEDGER_PATH,
  formatLedgerStatusChip,
  iterLedger,
  readLedgerLenient,
  readLedgerStrict,
  type LedgerRow,
} from "../lib/audit-ledger.ts";
import { startDashboardServer } from "../scripts/dev_dashboard.ts";

function rowLine(id: string, kind = "CRITICAL", ts = 1797268000000): string {
  return JSON.stringify({ deliveryId: id, kind, ts, status: "queued" });
}

describe("lib/audit-ledger (Bun.JSONL.parseChunk + SHA-256 bytes)", () => {
  test("pins Bun.JSONL API surface on Bun 1.4.5", () => {
    expect(Object.keys(Bun.JSONL).sort()).toEqual(["parse", "parseChunk"]);
    expect(DEFAULT_AUDIT_LEDGER_PATH.endsWith("audit/audit-ledger.jsonl")).toBe(
      true,
    );
  });

  test("5 valid rows (with UTF-8 BOM and no trailing newline) parse cleanly with raw-byte SHA-256", async () => {
    const dir = mkdtempSync(join(tmpdir(), "audit-ledger-valid-"));
    try {
      const path = join(dir, "ledger.jsonl");
      const text = [
        rowLine("d1"),
        rowLine("d2", "STEAM"),
        "",
        rowLine("d3", "LATENCY"),
        rowLine("d4"),
        rowLine("d5", "RECREATIONAL"),
      ].join("\n"); // no trailing newline + blank line
      const raw = new Uint8Array([
        0xef,
        0xbb,
        0xbf,
        ...new TextEncoder().encode(text),
      ]);
      await Bun.write(path, raw);

      const expectedSha = createHash("sha256").update(raw).digest("hex");
      expect(countNonEmptyLines(raw)).toBe(5);

      const strict = await readLedgerStrict(path);
      expect(strict.partial).toBe(false);
      expect(strict.error).toBeNull();
      expect(strict.rows).toHaveLength(5);
      expect(strict.lineCount).toBe(5);
      expect(strict.revision).toBe(expectedSha);

      const manifest = await buildIncidentManifest("d3", path);
      expect(manifest.ok).toBe(true);
      expect(manifest.status).toBe(200);
      if (manifest.ok) {
        expect(manifest.body.revision).toBe(expectedSha);
        expect(manifest.body.ledger).toEqual({
          bytes: raw.byteLength,
          lines: 5,
          sha256: expectedSha,
        });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("corrupt 3rd line: strict flags partial & refuses revision; lenient & streaming recover 4 rows", async () => {
    const dir = mkdtempSync(join(tmpdir(), "audit-ledger-corrupt-"));
    try {
      const path = join(dir, "ledger.jsonl");
      const text =
        [
          rowLine("d1"),
          rowLine("d2"),
          "{bad json line",
          rowLine("d4"),
          rowLine("d5"),
        ].join("\n") + "\n";
      await Bun.write(path, text);

      const strict = await readLedgerStrict(path);
      expect(strict.partial).toBe(true);
      expect(strict.error).toBeInstanceOf(SyntaxError);
      expect(strict.rows.map((r) => r.deliveryId)).toEqual(["d1", "d2"]);

      const manifest = await buildIncidentManifest("d1", path);
      expect(manifest.ok).toBe(false);
      expect(manifest.status).toBe(503);
      if (!manifest.ok && manifest.status === 503) {
        expect(manifest.body.code).toBe("LEDGER_PARTIAL");
        expect("revision" in manifest.body).toBe(false);
      }

      const lenient = await readLedgerLenient(path);
      expect(lenient.count).toBe(4);
      expect(lenient.skipped).toBe(1);
      expect(lenient.errors).toBe(1);
      expect(lenient.rows.map((r) => r.deliveryId)).toEqual([
        "d1",
        "d2",
        "d4",
        "d5",
      ]);

      const gen = iterLedger(path);
      const streamed: LedgerRow[] = [];
      let iterResult: IteratorResult<
        LedgerRow,
        { count: number; errors: number }
      >;
      while (!(iterResult = await gen.next()).done) {
        streamed.push(iterResult.value);
      }
      expect(streamed.map((r) => r.deliveryId)).toEqual([
        "d1",
        "d2",
        "d4",
        "d5",
      ]);
      expect(iterResult.value).toEqual({ count: 4, errors: 1 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("missing file returns empty honest results with empty-bytes SHA-256", async () => {
    const missing = join(tmpdir(), "does-not-exist-audit-ledger-99999.jsonl");
    const emptySha = createHash("sha256")
      .update(new Uint8Array(0))
      .digest("hex");

    const strict = await readLedgerStrict(missing);
    expect(strict.rows).toEqual([]);
    expect(strict.partial).toBe(false);
    expect(strict.revision).toBe(emptySha);

    const lenient = await readLedgerLenient(missing);
    expect(lenient).toEqual({ rows: [], count: 0, skipped: 0, errors: 0 });
  });

  test("dev_dashboard serves /api/incident/:id/manifest.json with 200, 404, and 503 LEDGER_PARTIAL", async () => {
    const dir = mkdtempSync(join(tmpdir(), "audit-ledger-http-"));
    const path = join(dir, "ledger.jsonl");
    const validText = `${rowLine("inc-1")}\n${rowLine("inc-2", "STEAM")}\n`;
    await Bun.write(path, validText);
    const expectedSha = createHash("sha256")
      .update(new TextEncoder().encode(validText))
      .digest("hex");

    const handle = startDashboardServer({
      port: 0,
      hostname: "127.0.0.1",
      apiOnly: true,
      watchFiles: false,
      auditLedgerPath: path,
    });
    try {
      const okRes = await fetch(
        `${handle.url.origin}/api/incident/inc-1/manifest.json`,
      );
      expect(okRes.status).toBe(200);
      expect(okRes.headers.get("cache-control")).toBe("no-store");
      const okBody = (await okRes.json()) as {
        revision: string;
        alert: LedgerRow;
        ledger: { bytes: number; lines: number; sha256: string };
      };
      expect(okBody.revision).toBe(expectedSha);
      expect(okBody.alert.deliveryId).toBe("inc-1");
      expect(okBody.ledger).toEqual({
        bytes: Buffer.byteLength(validText, "utf8"),
        lines: 2,
        sha256: expectedSha,
      });

      const missRes = await fetch(
        `${handle.url.origin}/api/incident/missing/manifest.json`,
      );
      expect(missRes.status).toBe(404);
      expect(await missRes.json()).toEqual({ code: "NOT_FOUND" });

      await Bun.write(
        path,
        `${rowLine("inc-1")}\n{corrupt\n${rowLine("inc-2")}\n`,
      );
      const partialRes = await fetch(
        `${handle.url.origin}/api/incident/inc-1/manifest.json`,
      );
      expect(partialRes.status).toBe(503);
      const partialBody = (await partialRes.json()) as Record<string, unknown>;
      expect(partialBody.code).toBe("LEDGER_PARTIAL");
      expect(typeof partialBody.error).toBe("string");
      expect("revision" in partialBody).toBe(false);

      const chipPartialRes = await fetch(
        `${handle.url.origin}/api/incident/ledger-status`,
      );
      expect(chipPartialRes.status).toBe(200);
      expect(await chipPartialRes.json()).toEqual({
        count: 2,
        skipped: 1,
        errors: 1,
        chip: { text: "▲ 1 skipped · ledger partial", tone: "amber" },
      });

      await Bun.write(path, validText);
      const chipCleanRes = await fetch(
        `${handle.url.origin}/api/incident/ledger-status`,
      );
      expect(chipCleanRes.status).toBe(200);
      expect(await chipCleanRes.json()).toEqual({
        count: 2,
        skipped: 0,
        errors: 0,
        chip: { text: "● 2 queued alerts", tone: "slate" },
      });
      expect(formatLedgerStatusChip({ count: 5, skipped: 0 })).toEqual({
        text: "● 5 queued alerts",
        tone: "slate",
      });
    } finally {
      handle.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
