import { describe, expect, test } from "bun:test";
import { stripANSI } from "bun";
import {
  CentsCell,
  INSPECT_CUSTOM,
  formatCentsUsd,
} from "../src/lib/cents_cell.ts";

const hasAnsi = (s: string) =>
  // oxlint-disable-next-line no-control-regex -- ANSI escapes are the target.
  /\x1b\[[0-9;]*m/.test(s);

describe("cents_cell", () => {
  test("formatCentsUsd handles sign, zero, padding, and large bigints", () => {
    expect(formatCentsUsd(0n)).toBe("$0.00");
    expect(formatCentsUsd(5n)).toBe("$0.05");
    expect(formatCentsUsd(123_456n)).toBe("$1,234.56");
    expect(formatCentsUsd(-123_456n)).toBe("-$1,234.56");
    expect(formatCentsUsd(123_456n, true)).toBe("+$1,234.56");
    expect(formatCentsUsd(-1n, true)).toBe("-$0.01");
    expect(formatCentsUsd(9_007_199_254_740_993n)).toBe(
      "$90,071,992,547,409.93",
    );
  });

  test("preserves exact bigint on .value and round-trips via toJSON()", () => {
    const cell = new CentsCell(-987_654_321_098_765n, {
      colorSign: true,
      showPlus: true,
    });
    expect(cell.value).toBe(-987_654_321_098_765n);
    expect(cell.toJSON()).toBe("-987654321098765");
    expect(BigInt(cell.toJSON())).toBe(cell.value);
    expect(JSON.stringify({ pnl: cell })).toBe('{"pnl":"-987654321098765"}');
  });

  test("handles undefined options, colors:false, colors:true, and colorSign:false", () => {
    const pos = new CentsCell(123_456n, { colorSign: true, showPlus: true });
    const neg = new CentsCell(-123_456n, { colorSign: true });
    const zero = new CentsCell(0n, { colorSign: true });
    const vol = new CentsCell(987_654n, false);

    // Direct call with options === undefined must not throw or emit ANSI
    expect(pos[INSPECT_CUSTOM](0, undefined)).toBe("+$1,234.56");
    expect(Bun.inspect(pos, { colors: false })).toBe("+$1,234.56");
    expect(hasAnsi(Bun.inspect(pos, { colors: false }))).toBe(false);

    const coloredPos = Bun.inspect(pos, { colors: true });
    expect(coloredPos).toContain("\x1b[92m");
    expect(stripANSI(coloredPos)).toBe("+$1,234.56");

    const coloredNeg = Bun.inspect(neg, { colors: true });
    expect(coloredNeg).toContain("\x1b[1m");
    expect(coloredNeg).toContain("\x1b[91m");
    expect(stripANSI(coloredNeg)).toBe("-$1,234.56");

    const coloredZero = Bun.inspect(zero, { colors: true });
    expect(coloredZero).toContain("\x1b[2m");
    expect(stripANSI(coloredZero)).toBe("$0.00");

    expect(hasAnsi(Bun.inspect(vol, { colors: true }))).toBe(false);
    expect(Bun.inspect(vol, { colors: true })).toBe("$9,876.54");
  });

  test("3-arg Bun.inspect.table renders CentsCell dollar strings cleanly", () => {
    const rows = [
      {
        MKT: 1,
        VOLUME: new CentsCell(4_500_000n, false),
        NET_PNL: new CentsCell(318_000n, { colorSign: true, showPlus: true }),
      },
      {
        MKT: 2,
        VOLUME: new CentsCell(1_200_000n, false),
        NET_PNL: new CentsCell(-86_000n, true),
      },
    ];

    const plain = Bun.inspect.table(rows, ["MKT", "VOLUME", "NET_PNL"], {
      colors: false,
    });
    expect(plain).toContain("$45,000.00");
    expect(plain).toContain("+$3,180.00");
    expect(plain).toContain("-$860.00");
    expect(plain).not.toContain("CentsCell");

    const colored = Bun.inspect.table(rows, ["MKT", "VOLUME", "NET_PNL"], {
      colors: true,
    });
    expect(colored).toContain("\x1b[92m");
    expect(colored).toContain("\x1b[91m");
    expect(colored).toContain("$45,000.00");
  });
});
