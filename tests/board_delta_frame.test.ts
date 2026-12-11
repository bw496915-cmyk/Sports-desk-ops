import { describe, expect, test } from "bun:test";
import { asBridgeChannelPackedWord32 } from "../design/domain-branded-types.ts";
import { NULL_BRIDGE_CHANNEL_WORD32 } from "../lib/bridge_and_channel_router.ts";
import {
  BOARD_DELTA_FRAME_BYTES,
  BOARD_DELTA_MAGIC,
  BOARD_DELTA_VERSION,
  BOARD_FLAG_NEXT_UNKNOWN,
  BOARD_FLAG_PLACEMENT_LINE_UNKNOWN,
  BOARD_FLAG_PREV_UNKNOWN,
  BOARD_FLAG_STALE_BOARD,
  BOARD_GENERATION_COMMIT,
  BOARD_LINE_DELTA,
  BOARD_MARKET_SIGNAL,
  BOARD_SIGNAL_STEAM,
  BOARD_WAGER_MATCH,
  BoardDeltaFrameError,
  packBoardDeltaBatch,
  packBoardDeltaFrame,
  readBoardDeltaBatch,
  readBoardDeltaFrame,
  type BoardDeltaFrame,
  type BoardDeltaFrameErrorCode,
} from "../lib/board_delta_frame.ts";

const NULL_ROUTE = NULL_BRIDGE_CHANNEL_WORD32;

function expectCode(run: () => unknown, code: BoardDeltaFrameErrorCode): void {
  try {
    run();
  } catch (error) {
    if (!(error instanceof BoardDeltaFrameError)) throw error;
    expect(error.code).toBe(code);
    return;
  }
  throw new Error(`expected BoardDeltaFrameError ${code}`);
}

function commit(frameCount: number): BoardDeltaFrame {
  return {
    messageType: BOARD_GENERATION_COMMIT,
    flags8: 0,
    routeWord32: NULL_ROUTE,
    generationU32: 9,
    prevGenerationU32: 8,
    frameCount,
    rowCount: 40,
    merkleRootPrefix32: 0xabcde012,
    dataWindowMaxEpochSec: 1_700_000_000,
  };
}

describe("board delta frames", () => {
  test("packs a line delta into the golden 32-byte layout", () => {
    const frame = packBoardDeltaFrame({
      messageType: BOARD_LINE_DELTA,
      flags8: BOARD_FLAG_PREV_UNKNOWN | BOARD_FLAG_NEXT_UNKNOWN,
      routeWord32: NULL_ROUTE,
      generationU32: 7,
      eventId32: 42,
      marketKey15: 339,
      deltaKind: 2,
      altOrdinal8: 1,
      prevLineHundredths: -350,
      nextLineHundredths: 100,
      dataWindowMaxEpochSec: 1_700_000_000,
    });
    expect(frame).toHaveLength(32);
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    expect(view.getUint8(0)).toBe(BOARD_DELTA_MAGIC);
    expect(view.getUint8(1)).toBe(BOARD_DELTA_VERSION);
    expect(view.getUint8(2)).toBe(BOARD_LINE_DELTA);
    expect(view.getUint8(3)).toBe(0x03);
    expect(view.getUint32(4, true)).toBe(0xffff_ffff);
    expect(view.getUint32(8, true)).toBe(7);
    expect(view.getUint32(12, true)).toBe(42);
    expect(view.getUint16(16, true)).toBe(339);
    expect(view.getUint8(18)).toBe(2);
    expect(view.getUint8(19)).toBe(1);
    expect(view.getInt32(20, true)).toBe(-350);
    expect(view.getInt32(24, true)).toBe(100);
    expect(view.getUint32(28, true)).toBe(1_700_000_000);
    expect(readBoardDeltaFrame(frame)).toMatchObject({
      messageType: BOARD_LINE_DELTA,
      prevLineHundredths: -350,
      nextLineHundredths: 100,
      altOrdinal8: 1,
    });
  });

  test("round-trips match, signal, and a batch that ends in a commit", () => {
    const route = asBridgeChannelPackedWord32(0x0211);
    const match = packBoardDeltaFrame({
      messageType: BOARD_WAGER_MATCH,
      flags8: BOARD_FLAG_STALE_BOARD | BOARD_FLAG_PLACEMENT_LINE_UNKNOWN,
      routeWord32: route,
      generationU32: 4,
      eventId32: 99,
      marketKey15: 15,
      matchKind: 1,
      legIndex8: 2,
      lineDeltaHundredths: -25,
      wagerNumber: 0x0102030405060708n,
    });
    const matchView = new DataView(match.buffer);
    expect(matchView.getBigUint64(24, true)).toBe(0x0102030405060708n);
    expect(readBoardDeltaFrame(match).messageType).toBe(BOARD_WAGER_MATCH);

    const signal = packBoardDeltaFrame({
      messageType: BOARD_MARKET_SIGNAL,
      flags8: 0,
      routeWord32: NULL_ROUTE,
      generationU32: 4,
      eventId32: 99,
      marketKey15: 15,
      signalKind: BOARD_SIGNAL_STEAM,
      windowGenerations8: 6,
      moveHundredths: 75,
      openLegCount: 3,
      openStakeCentsSat: 2500,
    });
    expect(readBoardDeltaFrame(signal)).toMatchObject({
      signalKind: BOARD_SIGNAL_STEAM,
      openStakeCentsSat: 2500,
      routeWord32: NULL_ROUTE,
    });

    const batch = packBoardDeltaBatch([
      readBoardDeltaFrame(match),
      readBoardDeltaFrame(signal),
      commit(3),
    ]);
    expect(batch.byteLength).toBe(BOARD_DELTA_FRAME_BYTES * 3);
    const decoded = readBoardDeltaBatch(batch);
    expect(decoded.map((item) => item.messageType)).toEqual([
      BOARD_WAGER_MATCH,
      BOARD_MARKET_SIGNAL,
      BOARD_GENERATION_COMMIT,
    ]);
    expect(decoded[2]).toMatchObject({ frameCount: 3, rowCount: 40 });
  });

  test("rejects a bad length, magic, version, and a batch with no commit", () => {
    expectCode(() => readBoardDeltaBatch(new Uint8Array(31)), "wrong_length");
    expectCode(() => readBoardDeltaBatch(new Uint8Array(0)), "wrong_length");
    const good = packBoardDeltaFrame(commit(1));
    const badMagic = new Uint8Array(good);
    badMagic[0] = 0x57;
    expectCode(() => readBoardDeltaFrame(badMagic), "invalid_magic");
    const badVersion = new Uint8Array(good);
    badVersion[1] = 2;
    expectCode(() => readBoardDeltaFrame(badVersion), "unsupported_version");
    const line = packBoardDeltaFrame({
      messageType: BOARD_LINE_DELTA,
      flags8: 0,
      routeWord32: NULL_ROUTE,
      generationU32: 1,
      eventId32: 1,
      marketKey15: 1,
      deltaKind: 0,
      altOrdinal8: 0,
      prevLineHundredths: 0,
      nextLineHundredths: 0,
      dataWindowMaxEpochSec: 1,
    });
    expectCode(() => readBoardDeltaBatch(line), "missing_commit");
    expectCode(
      () =>
        packBoardDeltaFrame({
          messageType: BOARD_LINE_DELTA,
          flags8: 0,
          routeWord32: asBridgeChannelPackedWord32(0x0211),
          generationU32: 1,
          eventId32: 1,
          marketKey15: 1,
          deltaKind: 0,
          altOrdinal8: 0,
          prevLineHundredths: 0,
          nextLineHundredths: 0,
          dataWindowMaxEpochSec: 1,
        }),
      "board_frame_routed",
    );
    expectCode(
      () =>
        packBoardDeltaFrame({
          messageType: BOARD_MARKET_SIGNAL,
          flags8: 0,
          routeWord32: NULL_ROUTE,
          generationU32: 1,
          eventId32: 1,
          marketKey15: 1,
          signalKind: 9,
          windowGenerations8: 1,
          moveHundredths: 0,
          openLegCount: 0,
          openStakeCentsSat: 0,
        }),
      "signal_kind_out_of_range",
    );
    expectCode(
      () =>
        packBoardDeltaFrame({
          messageType: BOARD_LINE_DELTA,
          flags8: 0x04,
          routeWord32: NULL_ROUTE,
          generationU32: 1,
          eventId32: 1,
          marketKey15: 1,
          deltaKind: 0,
          altOrdinal8: 0,
          prevLineHundredths: 0,
          nextLineHundredths: 0,
          dataWindowMaxEpochSec: 1,
        }),
      "invalid_flags",
    );
    expectCode(
      () =>
        packBoardDeltaFrame({
          messageType: BOARD_LINE_DELTA,
          flags8: 0,
          routeWord32: NULL_ROUTE,
          generationU32: 1,
          eventId32: 1,
          marketKey15: 40_000,
          deltaKind: 0,
          altOrdinal8: 0,
          prevLineHundredths: 0,
          nextLineHundredths: 0,
          dataWindowMaxEpochSec: 1,
        }),
      "market_out_of_range",
    );
  });
});
