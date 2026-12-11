import { describe, expect, test } from "bun:test";
import { NULL_BRIDGE_CHANNEL_WORD32 } from "../lib/bridge_and_channel_router.ts";
import {
  BOARD_FLAG_STALE_BOARD,
  BOARD_GENERATION_COMMIT,
  BOARD_LINE_DELTA,
  BOARD_WAGER_MATCH,
  packBoardDeltaBatch,
  type BoardDeltaFrame,
} from "../lib/board_delta_frame.ts";
import { BoardTelemetryHub } from "../lib/board_telemetry_hub.ts";
import {
  asTransportBridgeBitMask32,
  encodeBridgeChannelPackedWord32,
} from "../lib/bridge_and_channel_router.ts";
import type { NshSubscriberSocket } from "../lib/nsh_frame_codec.ts";

const F402_ROUTE = encodeBridgeChannelPackedWord32(
  "BRIDGE_01_F402_BET_TICKER_STREAM",
  "GSLIVE",
);
const P118_ROUTE = encodeBridgeChannelPackedWord32(
  "BRIDGE_03_GSLIVE_PARTNER118_TALLY",
  "GSLIVE",
);
const F402_MASK = asTransportBridgeBitMask32(1 << 1);
const P118_MASK = asTransportBridgeBitMask32(1 << 3);

class FakeSocket implements NshSubscriberSocket {
  readonly frames: Uint8Array[] = [];
  pauses = 0;
  resumes = 0;

  send(data: Uint8Array | ArrayBuffer): number {
    this.frames.push(data instanceof Uint8Array ? data : new Uint8Array(data));
    return data.byteLength;
  }

  pause(): void {
    this.pauses += 1;
  }

  resume(): void {
    this.resumes += 1;
  }
}

function commit(): BoardDeltaFrame {
  return {
    messageType: BOARD_GENERATION_COMMIT,
    flags8: 0,
    routeWord32: NULL_BRIDGE_CHANNEL_WORD32,
    generationU32: 3,
    prevGenerationU32: 2,
    frameCount: 3,
    rowCount: 2,
    merkleRootPrefix32: 0x11,
    dataWindowMaxEpochSec: 1_700_000_100,
  };
}

function line(): BoardDeltaFrame {
  return {
    messageType: BOARD_LINE_DELTA,
    flags8: 0,
    routeWord32: NULL_BRIDGE_CHANNEL_WORD32,
    generationU32: 3,
    eventId32: 10,
    marketKey15: 4,
    deltaKind: 1,
    altOrdinal8: 0,
    prevLineHundredths: 100,
    nextLineHundredths: 150,
    dataWindowMaxEpochSec: 1_700_000_100,
  };
}

function match(
  route: BoardDeltaFrame["routeWord32"],
  flags8 = 0,
): BoardDeltaFrame {
  return {
    messageType: BOARD_WAGER_MATCH,
    flags8,
    routeWord32: route,
    generationU32: 3,
    eventId32: 10,
    marketKey15: 4,
    matchKind: 1,
    legIndex8: 0,
    lineDeltaHundredths: 50,
    wagerNumber: 77n,
  };
}

describe("board telemetry hub", () => {
  test("sends board frames to every subscriber and routes match frames by bridge mask", () => {
    const hub = new BoardTelemetryHub();
    const f402a = new FakeSocket();
    const f402b = new FakeSocket();
    const p118 = new FakeSocket();
    hub.add(f402a, F402_MASK);
    hub.add(f402b, F402_MASK);
    hub.add(p118, P118_MASK);
    const batch = packBoardDeltaBatch([
      line(),
      match(F402_ROUTE),
      match(P118_ROUTE, BOARD_FLAG_STALE_BOARD),
      commit(),
    ]);
    const result = hub.publish(batch);
    expect(result.slices).toBe(2);
    expect(result.delivered).toBe(3);
    expect(f402a.frames[0]).toBe(f402b.frames[0]);
    expect(f402a.frames[0]).not.toBe(p118.frames[0]);
    expect(f402a.frames[0]!.byteLength).toBe(32 * 3);
    expect(p118.frames[0]!.byteLength).toBe(32 * 3);
    expect(f402a.frames[0]![2]).toBe(BOARD_LINE_DELTA);
    expect(f402a.frames[0]![32 + 2]).toBe(BOARD_WAGER_MATCH);
    expect(f402a.frames[0]![64 + 2]).toBe(BOARD_GENERATION_COMMIT);
    expect(p118.frames[0]![32 + 3]).toBe(BOARD_FLAG_STALE_BOARD);
  });

  test("a NULL route match is board-wide and does not decode the null word", () => {
    const hub = new BoardTelemetryHub();
    const nobody = new FakeSocket();
    hub.add(nobody, asTransportBridgeBitMask32(0));
    const batch = packBoardDeltaBatch([
      match(NULL_BRIDGE_CHANNEL_WORD32),
      commit(),
    ]);
    const result = hub.publish(batch);
    expect(result.delivered).toBe(1);
    expect(result.slices).toBe(1);
    expect(nobody.frames[0]!.byteLength).toBe(64);
    expect(nobody.frames[0]![2]).toBe(BOARD_WAGER_MATCH);
  });

  test("a backpressured send is counted and does not drop the other subscriber", () => {
    const hub = new BoardTelemetryHub();
    const slow = new FakeSocket();
    const ready = new FakeSocket();
    slow.send = () => -1;
    hub.add(slow, F402_MASK);
    hub.add(ready, F402_MASK);
    const result = hub.publish(packBoardDeltaBatch([line(), commit()]));
    expect(result.backpressured).toBe(1);
    expect(result.delivered).toBe(1);
    expect(result.slices).toBe(1);
    expect(ready.frames).toHaveLength(1);
  });
});
