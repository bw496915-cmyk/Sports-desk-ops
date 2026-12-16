import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  MAX_JSONL_INPUT_BYTES,
  MAX_JSONL_MALFORMED_RECORDS,
  mapPendingWagerRow,
  mapStreamWager,
  normalizeWagerRecord,
  parseJsonlValues,
  parseStreamFile,
  parseStreamText,
  type LedgerWagerRow,
} from "../scripts/publish_book_ledger.ts";

function unwrapNormalized(
  result: ReturnType<typeof normalizeWagerRecord>,
): LedgerWagerRow {
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error(
      `unexpected normalizeWagerRecord failure: ${result.reason}`,
    );
  }
  return result.row;
}

function streamRawRow(
  id: number,
  placedAt: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    WagerNumber: id,
    WagerType: "S",
    AmountWagered: 10000,
    ToWinAmount: 9000,
    InsertDateTime: placedAt,
    TicketWriter: "Internet",
    ShortDesc: `S.Football #${id % 300} Mississippi St +6 -110 - For Game ${"x".repeat(140)}`,
    ...extra,
  };
}

describe("normalizeWagerRecord", () => {
  test("stream and pending normalizers are byte-identical to legacy mappers", () => {
    const rawStream = {
      WagerNumber: 772349325,
      AgentID: "LAKEVIEW",
      CustomerID: "LV20",
      Login: "secret-stream-login",
      AgentLogin: "secret-stream-agent-login",
      Password: "secret-stream-password",
      WagerType: "M",
      AmountWagered: 11471,
      ToWinAmount: 9576,
      InsertDateTime: "2026-12-11 12:29:50.597",
      TicketWriter: "Internet",
      ShortDesc:
        "M.G325\nBasketball - Rice W vs Houston W / 1st Half / Total / Under 53.5 -120",
    };
    const expectedStream = mapStreamWager(rawStream);
    expect(expectedStream).not.toBeNull();
    const streamRow = unwrapNormalized(
      normalizeWagerRecord("stream", rawStream),
    );
    expect(JSON.stringify(streamRow)).toBe(JSON.stringify(expectedStream));
    const streamJson = JSON.stringify(streamRow);
    expect(streamJson).not.toContain("secret-stream-login");
    expect(streamJson).not.toContain("secret-stream-agent-login");
    expect(streamJson).not.toContain("secret-stream-password");
    expect(Object.keys(streamRow)).not.toContain("Login");
    expect(Object.keys(streamRow)).not.toContain("AgentLogin");
    expect(Object.keys(streamRow)).not.toContain("Password");

    const rawPending = {
      TicketNumber: 556677,
      wagerNumber: "1",
      agent: { id: "AG-NESTED-7", key: "IGNORED-KEY" },
      CustomerID: "C-PEND",
      PlacedOn: "Internet",
      wagerType: "S",
      wagered: 250,
      toWin: 200,
      description: "S.Football #190 Mississippi St +6 -110 - For Game",
      acceptedAt: "2026-12-11 11:00:00.000",
      Login: "secret-pending-login",
      Password: "secret-pending-password",
      LoginName: "secret-pending-login-name",
    };
    const expectedPending = mapPendingWagerRow(rawPending);
    expect(expectedPending).not.toBeNull();
    const pendingRow = unwrapNormalized(
      normalizeWagerRecord("pending", rawPending),
    );
    expect(JSON.stringify(pendingRow)).toBe(JSON.stringify(expectedPending));
    expect(pendingRow.wagerId).toBe("556677");
    expect(pendingRow.agentId).toBe("AG-NESTED-7");
    expect(pendingRow.writer).toBe("Internet");
    const pendingJson = JSON.stringify(pendingRow);
    expect(pendingJson).not.toContain("secret-pending-login");
    expect(pendingJson).not.toContain("secret-pending-login-name");
    expect(pendingJson).not.toContain("secret-pending-password");
    expect(Object.keys(pendingRow)).not.toContain("Login");
    expect(Object.keys(pendingRow)).not.toContain("LoginName");
    expect(Object.keys(pendingRow)).not.toContain("Password");
  });

  test("blank or missing ids fail invalid_id; non-objects fail invalid_shape", () => {
    for (const source of ["stream", "pending"] as const) {
      for (const raw of [
        {},
        { WagerNumber: "   ", wagerNumber: "", TicketNumber: "  " },
        { ticketNumber: null, ticketKey: "", wagerNumber: "" },
      ]) {
        expect(normalizeWagerRecord(source, raw)).toEqual({
          ok: false,
          reason: "invalid_id",
        });
      }
      for (const raw of [null, 42, "x"]) {
        expect(normalizeWagerRecord(source, raw)).toEqual({
          ok: false,
          reason: "invalid_shape",
        });
      }
    }
  });
});

const OLD_PLACED_AT = "2026-12-01 10:00:00.000";
const NEW_PLACED_AT = "2026-12-11 10:00:00.000";

interface StreamFixture {
  readonly bytes: Uint8Array;
  readonly oldIds: string[];
  readonly newIds: string[];
  readonly rowCount: number;
}

function buildStreamFixture(): StreamFixture {
  const oldIds: string[] = [];
  const newIds: string[] = [];
  const lines: string[] = [];
  const rowCount = 1200;
  for (let i = 0; i < rowCount; i++) {
    const id = 800_000 + i;
    const isOld = i < 700;
    const placedAt = isOld ? OLD_PLACED_AT : NEW_PLACED_AT;
    if (isOld) oldIds.push(String(id));
    else newIds.push(String(id));
    lines.push(JSON.stringify(streamRawRow(id, placedAt)));
    if (i === 350 || i === 950) {
      // Control-character line larger than a stream chunk and spanning
      // multiple chunk boundaries.
      lines.push(`\u0001${"z".repeat(200_000)}`);
    }
  }
  // Final valid row intentionally has no trailing newline.
  const encoder = new TextEncoder();
  const payload = encoder.encode(lines.join("\n"));
  const bom = new Uint8Array([0xef, 0xbb, 0xbf]);
  const bytes = new Uint8Array(bom.length + payload.length);
  bytes.set(bom, 0);
  bytes.set(payload, bom.length);
  expect(bytes.byteLength).toBeGreaterThan(150_000);
  return { bytes, oldIds, newIds, rowCount };
}

describe("streaming ingest contract", () => {
  test("parseStreamFile is chunk-invariant with BOM, control-char lines, and unterminated tail", async () => {
    const fixture = buildStreamFixture();
    const dir = mkdtempSync(join(tmpdir(), "ledger-ingest-contract-"));
    try {
      const path = join(dir, "stream.jsonl");
      await Bun.write(path, fixture.bytes);

      const buffered = parseStreamText(fixture.bytes);
      const streamed = await parseStreamFile(Bun.file(path));

      expect(streamed.mapped).toEqual(buffered.mapped);
      expect(streamed.skippedRecords).toBe(buffered.skippedRecords);
      expect(streamed.skippedRecords).toBe(2);
      expect(streamed.records).toBe(buffered.records);
      expect(streamed.records).toBe(fixture.rowCount);
      expect(streamed.mapped).toHaveLength(fixture.rowCount);
      expect(streamed.outOfWindow).toBe(0);
      expect(streamed.mappingErrors).toBe(0);
      expect(streamed.records).toBe(
        streamed.mapped.length + streamed.outOfWindow + streamed.mappingErrors,
      );
      expect(streamed.minMs).toBe(buffered.minMs);
      expect(streamed.maxMs).toBe(buffered.maxMs);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("sinceMs window fold drops older rows without changing skipped count", async () => {
    const fixture = buildStreamFixture();
    const dir = mkdtempSync(join(tmpdir(), "ledger-ingest-window-"));
    try {
      const path = join(dir, "stream.jsonl");
      await Bun.write(path, fixture.bytes);
      const sinceMs = Date.parse("2026-12-05T00:00:00.000");

      const unfiltered = parseStreamText(fixture.bytes);
      const textWindowed = parseStreamText(fixture.bytes, { sinceMs });
      const fileWindowed = await parseStreamFile(Bun.file(path), { sinceMs });

      const mappedIds = textWindowed.mapped.map((w) => w.wagerId);
      const oldIds = new Set(fixture.oldIds);
      expect(mappedIds.some((id) => oldIds.has(id))).toBe(false);
      expect(textWindowed.outOfWindow).toBe(fixture.oldIds.length);
      expect(textWindowed.mapped).toHaveLength(fixture.newIds.length);
      expect(mappedIds).toEqual(fixture.newIds);
      expect(textWindowed.skippedRecords).toBe(unfiltered.skippedRecords);
      expect(textWindowed.skippedRecords).toBe(2);
      expect(textWindowed.records).toBe(fixture.rowCount);
      expect(textWindowed.records).toBe(
        textWindowed.mapped.length +
          textWindowed.outOfWindow +
          textWindowed.mappingErrors,
      );

      expect(fileWindowed.mapped.map((w) => w.wagerId)).toEqual(mappedIds);
      expect(fileWindowed.outOfWindow).toBe(textWindowed.outOfWindow);
      expect(fileWindowed.skippedRecords).toBe(textWindowed.skippedRecords);
      expect(fileWindowed.records).toBe(textWindowed.records);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("string and byte BOM parity with padded string fields", () => {
    const row = (id: number) =>
      JSON.stringify({
        WagerNumber: id,
        CustomerID: "  C-1  ",
        WagerType: "S",
        AmountWagered: 100,
        ToWinAmount: 90,
        InsertDateTime: NEW_PLACED_AT,
        ShortDesc: "S.Football #1 Team +1 -110",
      });
    const text = `\uFEFF${row(1)}\n${row(2)}\n`;
    const fromString = parseStreamText(text);
    const fromBytes = parseStreamText(new TextEncoder().encode(text));
    expect(fromString.mapped.map((w) => w.wagerId)).toEqual(["1", "2"]);
    expect(fromBytes.mapped.map((w) => w.wagerId)).toEqual(["1", "2"]);
    expect(fromBytes.mapped).toEqual(fromString.mapped);
    expect(fromString.skippedRecords).toBe(0);
    expect(fromBytes.skippedRecords).toBe(0);
  });

  test("negative bounds: oversized UTF-8 string and malformed record cap fail closed", () => {
    const nonAscii = "\u0800";
    const chars = Math.floor(MAX_JSONL_INPUT_BYTES / 3) + 1;
    expect(chars).toBeLessThan(MAX_JSONL_INPUT_BYTES);
    const oversized = nonAscii.repeat(chars);
    expect(() => parseStreamText(oversized)).toThrow(
      /ERR_JSONL_INPUT_TOO_LARGE/,
    );
    expect(() => parseJsonlValues(oversized)).toThrow(
      /ERR_JSONL_INPUT_TOO_LARGE/,
    );

    const bad = `${Array.from(
      { length: MAX_JSONL_MALFORMED_RECORDS + 1 },
      () => "{broken",
    ).join("\n")}\n`;
    expect(() => parseJsonlValues(bad)).toThrow(
      /ERR_JSONL_MALFORMED_RECORD_LIMIT/,
    );
    expect(() => parseStreamText(bad)).toThrow(
      /ERR_JSONL_MALFORMED_RECORD_LIMIT/,
    );
  });
});
