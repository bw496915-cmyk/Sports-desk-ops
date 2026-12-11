/**
 * @file lib/board_delta_frame.ts
 * @description 32-byte little-endian board delta frames for the desk WebSocket.
 *
 * Magic `0x42` ("B") is distinct from the wager tick `0x57` and the NSH blotter
 * `0x4e`. Every byte of a frame is written. A batch is `k` frames and the last
 * frame is `GENERATION_COMMIT`.
 *
 *   0  u8  magic 0x42
 *   1  u8  version 1
 *   2  u8  messageType
 *   3  u8  flags8
 *   4  u32 routeWord32 (`NULL_BRIDGE_CHANNEL_WORD32` on board-level frames)
 *   8  ..31 message body
 */

import type { BridgeChannelPackedWord32 } from "../design/domain-branded-types.ts";
import { asBridgeChannelPackedWord32 } from "../design/domain-branded-types.ts";
import { NULL_BRIDGE_CHANNEL_WORD32 } from "./bridge_and_channel_router.ts";
import { decodeBridgeChannelPackedWord32 } from "./nsh_frame_schema.ts";

export const BOARD_DELTA_FRAME_BYTES = 32 as const;
export const BOARD_DELTA_MAGIC = 0x42;
export const BOARD_DELTA_VERSION = 1;

export const BOARD_LINE_DELTA = 1;
export const BOARD_WAGER_MATCH = 2;
export const BOARD_MARKET_SIGNAL = 3;
export const BOARD_GENERATION_COMMIT = 4;

/** `BOARD_LINE_DELTA` flags8. */
export const BOARD_FLAG_PREV_UNKNOWN = 0x01;
export const BOARD_FLAG_NEXT_UNKNOWN = 0x02;
/** `BOARD_WAGER_MATCH` flags8. */
export const BOARD_FLAG_STALE_BOARD = 0x01;
export const BOARD_FLAG_PLACEMENT_LINE_UNKNOWN = 0x02;

export const BOARD_SIGNAL_STEAM = 1;
export const BOARD_SIGNAL_RLM = 2;
export const BOARD_SIGNAL_LINE_ALERT = 3;
export const BOARD_SIGNAL_PRICE_ALERT = 4;

const INT32_MIN = -0x8000_0000;
const INT32_MAX = 0x7fff_ffff;
const UINT32_MAX = 0xffff_ffff;
const UINT64_MAX = 0xffffffffffffffffn;
const MARKET_KEY_MAX = 0x7fff;

export type BoardDeltaFrameErrorCode =
  | "wrong_length"
  | "invalid_magic"
  | "unsupported_version"
  | "unknown_message_type"
  | "invalid_flags"
  | "invalid_route_word"
  | "board_frame_routed"
  | "market_out_of_range"
  | "line_out_of_range"
  | "generation_out_of_range"
  | "signal_kind_out_of_range"
  | "wager_number_out_of_range"
  | "count_out_of_range"
  | "missing_commit";

export class BoardDeltaFrameError extends Error {
  readonly code: BoardDeltaFrameErrorCode;

  constructor(code: BoardDeltaFrameErrorCode, detail: string) {
    super(`ERR_BOARD_DELTA_FRAME: ${code}: ${detail}`);
    this.name = "BoardDeltaFrameError";
    this.code = code;
  }
}

interface BoardFrameHeader {
  readonly flags8: number;
  readonly routeWord32: BridgeChannelPackedWord32;
}

export interface BoardLineDeltaFrame extends BoardFrameHeader {
  readonly messageType: typeof BOARD_LINE_DELTA;
  readonly generationU32: number;
  readonly eventId32: number;
  readonly marketKey15: number;
  readonly deltaKind: number;
  readonly altOrdinal8: number;
  readonly prevLineHundredths: number;
  readonly nextLineHundredths: number;
  readonly dataWindowMaxEpochSec: number;
}

export interface BoardWagerMatchFrame extends BoardFrameHeader {
  readonly messageType: typeof BOARD_WAGER_MATCH;
  readonly generationU32: number;
  readonly eventId32: number;
  readonly marketKey15: number;
  readonly matchKind: number;
  readonly legIndex8: number;
  readonly lineDeltaHundredths: number;
  readonly wagerNumber: bigint;
}

export interface BoardMarketSignalFrame extends BoardFrameHeader {
  readonly messageType: typeof BOARD_MARKET_SIGNAL;
  readonly generationU32: number;
  readonly eventId32: number;
  readonly marketKey15: number;
  readonly signalKind: number;
  readonly windowGenerations8: number;
  readonly moveHundredths: number;
  readonly openLegCount: number;
  readonly openStakeCentsSat: number;
}

export interface BoardGenerationCommitFrame extends BoardFrameHeader {
  readonly messageType: typeof BOARD_GENERATION_COMMIT;
  readonly generationU32: number;
  readonly prevGenerationU32: number;
  readonly frameCount: number;
  readonly rowCount: number;
  readonly merkleRootPrefix32: number;
  readonly dataWindowMaxEpochSec: number;
}

export type BoardDeltaFrame =
  | BoardLineDeltaFrame
  | BoardWagerMatchFrame
  | BoardMarketSignalFrame
  | BoardGenerationCommitFrame;

function fail(code: BoardDeltaFrameErrorCode, detail: string): never {
  throw new BoardDeltaFrameError(code, detail);
}

function assertU32(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0 || value > UINT32_MAX) {
    fail("generation_out_of_range", `${label} is not a u32: ${String(value)}`);
  }
}

function assertCount(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0 || value > UINT32_MAX) {
    fail("count_out_of_range", `${label} is not a u32: ${String(value)}`);
  }
}

function assertI32(value: number, label: string): void {
  if (!Number.isInteger(value) || value < INT32_MIN || value > INT32_MAX) {
    fail("line_out_of_range", `${label} is not an i32: ${String(value)}`);
  }
}

function assertMarket(value: number): void {
  if (!Number.isInteger(value) || value < 0 || value > MARKET_KEY_MAX) {
    fail(
      "market_out_of_range",
      `marketKey15 ${String(value)} is outside 0..32767`,
    );
  }
}

function assertU8(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0 || value > 0xff) {
    fail("count_out_of_range", `${label} is not a u8: ${String(value)}`);
  }
}

function assertFlags(flags8: number, allowedMask: number): void {
  assertU8(flags8, "flags8");
  if ((flags8 & ~allowedMask) !== 0) {
    fail(
      "invalid_flags",
      `flags8 0x${flags8.toString(16)} has bits outside 0x${allowedMask.toString(16)}`,
    );
  }
}

function assertBoardRoute(routeWord32: BridgeChannelPackedWord32): void {
  if (routeWord32 !== NULL_BRIDGE_CHANNEL_WORD32) {
    fail(
      "board_frame_routed",
      `board-level frame route 0x${(routeWord32 >>> 0).toString(16)} is not NULL_BRIDGE_CHANNEL_WORD32`,
    );
  }
}

function assertRoutedOrNull(routeWord32: BridgeChannelPackedWord32): void {
  if (routeWord32 === NULL_BRIDGE_CHANNEL_WORD32) return;
  try {
    decodeBridgeChannelPackedWord32(routeWord32);
  } catch (error) {
    fail(
      "invalid_route_word",
      error instanceof Error ? error.message : String(error),
    );
  }
}

function writeFrameHeader(
  view: DataView,
  messageType: number,
  flags8: number,
  routeWord32: BridgeChannelPackedWord32,
): void {
  view.setUint8(0, BOARD_DELTA_MAGIC);
  view.setUint8(1, BOARD_DELTA_VERSION);
  view.setUint8(2, messageType);
  view.setUint8(3, flags8);
  view.setUint32(4, routeWord32 >>> 0, true);
}

export class BoardDeltaFrameWriter {
  /** Eight little-endian words; the byte view shares this buffer. */
  private readonly words = new Uint32Array(BOARD_DELTA_FRAME_BYTES / 4);
  private readonly bytes = new Uint8Array(this.words.buffer);
  private readonly view = new DataView(this.words.buffer);

  /** Internal view, overwritten by the next `write()`. */
  write(frame: BoardDeltaFrame): Uint8Array {
    this.words.fill(0);
    switch (frame.messageType) {
      case BOARD_LINE_DELTA:
        assertFlags(
          frame.flags8,
          BOARD_FLAG_PREV_UNKNOWN | BOARD_FLAG_NEXT_UNKNOWN,
        );
        assertBoardRoute(frame.routeWord32);
        assertU32(frame.generationU32, "generationU32");
        assertU32(frame.eventId32, "eventId32");
        assertMarket(frame.marketKey15);
        assertU8(frame.deltaKind, "deltaKind");
        assertU8(frame.altOrdinal8, "altOrdinal8");
        assertI32(frame.prevLineHundredths, "prevLineHundredths");
        assertI32(frame.nextLineHundredths, "nextLineHundredths");
        assertU32(frame.dataWindowMaxEpochSec, "dataWindowMaxEpochSec");
        writeFrameHeader(
          this.view,
          frame.messageType,
          frame.flags8,
          frame.routeWord32,
        );
        this.view.setUint32(8, frame.generationU32, true);
        this.view.setUint32(12, frame.eventId32, true);
        this.view.setUint16(16, frame.marketKey15, true);
        this.view.setUint8(18, frame.deltaKind);
        this.view.setUint8(19, frame.altOrdinal8);
        this.view.setInt32(20, frame.prevLineHundredths, true);
        this.view.setInt32(24, frame.nextLineHundredths, true);
        this.view.setUint32(28, frame.dataWindowMaxEpochSec, true);
        break;
      case BOARD_WAGER_MATCH:
        assertFlags(
          frame.flags8,
          BOARD_FLAG_STALE_BOARD | BOARD_FLAG_PLACEMENT_LINE_UNKNOWN,
        );
        assertRoutedOrNull(frame.routeWord32);
        assertU32(frame.generationU32, "generationU32");
        assertU32(frame.eventId32, "eventId32");
        assertMarket(frame.marketKey15);
        assertU8(frame.matchKind, "matchKind");
        assertU8(frame.legIndex8, "legIndex8");
        assertI32(frame.lineDeltaHundredths, "lineDeltaHundredths");
        if (
          typeof frame.wagerNumber !== "bigint" ||
          frame.wagerNumber < 0n ||
          frame.wagerNumber > UINT64_MAX
        ) {
          fail("wager_number_out_of_range", String(frame.wagerNumber));
        }
        writeFrameHeader(
          this.view,
          frame.messageType,
          frame.flags8,
          frame.routeWord32,
        );
        this.view.setUint32(8, frame.generationU32, true);
        this.view.setUint32(12, frame.eventId32, true);
        this.view.setUint16(16, frame.marketKey15, true);
        this.view.setUint8(18, frame.matchKind);
        this.view.setUint8(19, frame.legIndex8);
        this.view.setInt32(20, frame.lineDeltaHundredths, true);
        this.view.setBigUint64(24, frame.wagerNumber, true);
        break;
      case BOARD_MARKET_SIGNAL:
        assertFlags(frame.flags8, 0);
        assertRoutedOrNull(frame.routeWord32);
        assertU32(frame.generationU32, "generationU32");
        assertU32(frame.eventId32, "eventId32");
        assertMarket(frame.marketKey15);
        if (
          frame.signalKind !== BOARD_SIGNAL_STEAM &&
          frame.signalKind !== BOARD_SIGNAL_RLM &&
          frame.signalKind !== BOARD_SIGNAL_LINE_ALERT &&
          frame.signalKind !== BOARD_SIGNAL_PRICE_ALERT
        ) {
          fail("signal_kind_out_of_range", String(frame.signalKind));
        }
        assertU8(frame.windowGenerations8, "windowGenerations8");
        assertI32(frame.moveHundredths, "moveHundredths");
        assertCount(frame.openLegCount, "openLegCount");
        assertCount(frame.openStakeCentsSat, "openStakeCentsSat");
        writeFrameHeader(
          this.view,
          frame.messageType,
          frame.flags8,
          frame.routeWord32,
        );
        this.view.setUint32(8, frame.generationU32, true);
        this.view.setUint32(12, frame.eventId32, true);
        this.view.setUint16(16, frame.marketKey15, true);
        this.view.setUint8(18, frame.signalKind);
        this.view.setUint8(19, frame.windowGenerations8);
        this.view.setInt32(20, frame.moveHundredths, true);
        this.view.setUint32(24, frame.openLegCount, true);
        this.view.setUint32(28, frame.openStakeCentsSat, true);
        break;
      case BOARD_GENERATION_COMMIT:
        assertFlags(frame.flags8, 0);
        assertBoardRoute(frame.routeWord32);
        assertU32(frame.generationU32, "generationU32");
        assertU32(frame.prevGenerationU32, "prevGenerationU32");
        assertCount(frame.frameCount, "frameCount");
        assertCount(frame.rowCount, "rowCount");
        assertU32(frame.merkleRootPrefix32, "merkleRootPrefix32");
        assertU32(frame.dataWindowMaxEpochSec, "dataWindowMaxEpochSec");
        writeFrameHeader(
          this.view,
          frame.messageType,
          frame.flags8,
          frame.routeWord32,
        );
        this.view.setUint32(8, frame.generationU32, true);
        this.view.setUint32(12, frame.prevGenerationU32, true);
        this.view.setUint32(16, frame.frameCount, true);
        this.view.setUint32(20, frame.rowCount, true);
        this.view.setUint32(24, frame.merkleRootPrefix32, true);
        this.view.setUint32(28, frame.dataWindowMaxEpochSec, true);
        break;
      default: {
        const unknown: never = frame;
        fail("unknown_message_type", String(unknown));
      }
    }
    return this.bytes;
  }
}

export function packBoardDeltaFrame(frame: BoardDeltaFrame): Uint8Array {
  return new BoardDeltaFrameWriter().write(frame).slice();
}

function readHeader(view: DataView): {
  readonly messageType: number;
  readonly flags8: number;
  readonly routeWord32: BridgeChannelPackedWord32;
} {
  const magic = view.getUint8(0);
  if (magic !== BOARD_DELTA_MAGIC) {
    fail("invalid_magic", `expected 0x42, got 0x${magic.toString(16)}`);
  }
  const version = view.getUint8(1);
  if (version !== BOARD_DELTA_VERSION) {
    fail("unsupported_version", `expected 1, got ${version}`);
  }
  return {
    messageType: view.getUint8(2),
    flags8: view.getUint8(3),
    routeWord32: asBridgeChannelPackedWord32(view.getUint32(4, true)),
  };
}

export function readBoardDeltaFrame(bytes: Uint8Array): BoardDeltaFrame {
  if (bytes.byteLength !== BOARD_DELTA_FRAME_BYTES) {
    fail("wrong_length", `expected 32 bytes, got ${bytes.byteLength}`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const header = readHeader(view);
  const frame = readBody(view, header);
  new BoardDeltaFrameWriter().write(frame);
  return frame;
}

function readBody(
  view: DataView,
  header: {
    readonly messageType: number;
    readonly flags8: number;
    readonly routeWord32: BridgeChannelPackedWord32;
  },
): BoardDeltaFrame {
  switch (header.messageType) {
    case BOARD_LINE_DELTA:
      return {
        ...header,
        messageType: BOARD_LINE_DELTA,
        generationU32: view.getUint32(8, true),
        eventId32: view.getUint32(12, true),
        marketKey15: view.getUint16(16, true),
        deltaKind: view.getUint8(18),
        altOrdinal8: view.getUint8(19),
        prevLineHundredths: view.getInt32(20, true),
        nextLineHundredths: view.getInt32(24, true),
        dataWindowMaxEpochSec: view.getUint32(28, true),
      };
    case BOARD_WAGER_MATCH:
      return {
        ...header,
        messageType: BOARD_WAGER_MATCH,
        generationU32: view.getUint32(8, true),
        eventId32: view.getUint32(12, true),
        marketKey15: view.getUint16(16, true),
        matchKind: view.getUint8(18),
        legIndex8: view.getUint8(19),
        lineDeltaHundredths: view.getInt32(20, true),
        wagerNumber: view.getBigUint64(24, true),
      };
    case BOARD_MARKET_SIGNAL:
      return {
        ...header,
        messageType: BOARD_MARKET_SIGNAL,
        generationU32: view.getUint32(8, true),
        eventId32: view.getUint32(12, true),
        marketKey15: view.getUint16(16, true),
        signalKind: view.getUint8(18),
        windowGenerations8: view.getUint8(19),
        moveHundredths: view.getInt32(20, true),
        openLegCount: view.getUint32(24, true),
        openStakeCentsSat: view.getUint32(28, true),
      };
    case BOARD_GENERATION_COMMIT:
      return {
        ...header,
        messageType: BOARD_GENERATION_COMMIT,
        generationU32: view.getUint32(8, true),
        prevGenerationU32: view.getUint32(12, true),
        frameCount: view.getUint32(16, true),
        rowCount: view.getUint32(20, true),
        merkleRootPrefix32: view.getUint32(24, true),
        dataWindowMaxEpochSec: view.getUint32(28, true),
      };
    default:
      fail("unknown_message_type", String(header.messageType));
  }
}

/** Re-validates every frame. The last frame must be `GENERATION_COMMIT`. */
export function readBoardDeltaBatch(bytes: Uint8Array): BoardDeltaFrame[] {
  if (
    bytes.byteLength === 0 ||
    bytes.byteLength % BOARD_DELTA_FRAME_BYTES !== 0
  ) {
    fail(
      "wrong_length",
      `expected a positive multiple of 32, got ${bytes.byteLength}`,
    );
  }
  const frames: BoardDeltaFrame[] = [];
  for (
    let offset = 0;
    offset < bytes.byteLength;
    offset += BOARD_DELTA_FRAME_BYTES
  ) {
    frames.push(
      readBoardDeltaFrame(
        bytes.subarray(offset, offset + BOARD_DELTA_FRAME_BYTES),
      ),
    );
  }
  const last = frames[frames.length - 1]!;
  if (last.messageType !== BOARD_GENERATION_COMMIT) {
    fail("missing_commit", `batch ends with message type ${last.messageType}`);
  }
  return frames;
}

export function packBoardDeltaBatch(
  frames: readonly BoardDeltaFrame[],
): Uint8Array {
  if (frames.length === 0) {
    fail("wrong_length", "a batch needs at least the commit frame");
  }
  const last = frames[frames.length - 1]!;
  if (last.messageType !== BOARD_GENERATION_COMMIT) {
    fail("missing_commit", `batch ends with message type ${last.messageType}`);
  }
  const writer = new BoardDeltaFrameWriter();
  const out = new Uint8Array(frames.length * BOARD_DELTA_FRAME_BYTES);
  for (let index = 0; index < frames.length; index += 1) {
    out.set(writer.write(frames[index]!), index * BOARD_DELTA_FRAME_BYTES);
  }
  return out;
}
