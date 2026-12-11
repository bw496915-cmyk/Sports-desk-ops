/**
 * @file lib/board_telemetry_hub.ts
 * @description Fan-out for a board-delta batch on the `"board-deltas"` topic.
 *
 * Line-delta and generation-commit frames go to every subscriber. Match and
 * signal frames go only to sockets whose `TransportBridgeBitMask32` includes
 * the frame's bridge ordinal. `NULL_BRIDGE_CHANNEL_WORD32` is board-level and
 * is never passed to `decodeBridgeChannelPackedWord32`.
 *
 * Each distinct subscriber mask is one bridge class. The batch for that class
 * is `.slice()`'d once and shared by every socket in the class.
 */

import type { TransportBridgeBitMask32 } from "../design/domain-branded-types.ts";
import { asBridgeChannelPackedWord32 } from "../design/domain-branded-types.ts";
import { NULL_BRIDGE_CHANNEL_WORD32 } from "./bridge_and_channel_router.ts";
import {
  BOARD_DELTA_FRAME_BYTES,
  BOARD_GENERATION_COMMIT,
  BOARD_LINE_DELTA,
  readBoardDeltaBatch,
} from "./board_delta_frame.ts";
import {
  sendNshFrameToSubscriber,
  type NshSubscriberSocket,
} from "./nsh_frame_codec.ts";
import { decodeBridgeChannelPackedWord32 } from "./nsh_frame_schema.ts";

export const BOARD_DELTAS_TOPIC = "board-deltas";

const BOARD_WIDE_ORDINAL = 0xff;

export interface BoardDeltaBroadcastResult {
  readonly clients: number;
  readonly delivered: number;
  readonly skippedByBridgeMask: number;
  readonly backpressured: number;
  readonly dropped: number;
  /** One per distinct subscriber mask that received a batch. */
  readonly slices: number;
}

export class BoardTelemetryHub {
  private readonly clients = new Map<
    NshSubscriberSocket,
    TransportBridgeBitMask32
  >();
  private maskScratch = new Uint32Array(8);
  private ordinalScratch = new Uint32Array(8);
  private copyScratch = new Uint8Array(BOARD_DELTA_FRAME_BYTES);

  add(
    socket: NshSubscriberSocket,
    allowedBridgesMask32: TransportBridgeBitMask32,
  ): void {
    this.clients.set(socket, allowedBridgesMask32);
  }

  remove(socket: NshSubscriberSocket): boolean {
    return this.clients.delete(socket);
  }

  get size(): number {
    return this.clients.size;
  }

  publish(batch: Uint8Array): BoardDeltaBroadcastResult {
    readBoardDeltaBatch(batch);
    const frameCount = batch.byteLength / BOARD_DELTA_FRAME_BYTES;
    this.ensureOrdinals(frameCount);
    const view = new DataView(batch.buffer, batch.byteOffset, batch.byteLength);
    for (let index = 0; index < frameCount; index += 1) {
      this.ordinalScratch[index] = this.ordinalAt(
        view,
        index * BOARD_DELTA_FRAME_BYTES,
      );
    }

    const maskCount = this.collectMasks();
    let delivered = 0;
    let skippedByBridgeMask = 0;
    let backpressured = 0;
    let dropped = 0;
    let slices = 0;

    for (let maskIndex = 0; maskIndex < maskCount; maskIndex += 1) {
      const mask = this.maskScratch[maskIndex]!;
      const included = this.countIncluded(frameCount, mask);
      const shared =
        included === frameCount
          ? batch.slice()
          : this.copyIncluded(batch, frameCount, mask, included);
      slices += 1;
      for (const [socket, socketMask] of this.clients) {
        if (socketMask !== mask) continue;
        if (included === 0) {
          skippedByBridgeMask += 1;
          continue;
        }
        const outcome = sendNshFrameToSubscriber(socket, shared);
        switch (outcome.disposition) {
          case "PUBLISHED":
            delivered += 1;
            break;
          case "BACKPRESSURED":
            backpressured += 1;
            break;
          case "DROPPED":
            dropped += 1;
            break;
          default: {
            const exhaustive: never = outcome.disposition;
            throw new Error(`unhandled disposition: ${String(exhaustive)}`);
          }
        }
      }
    }

    return {
      clients: this.clients.size,
      delivered,
      skippedByBridgeMask,
      backpressured,
      dropped,
      slices,
    };
  }

  private ensureOrdinals(frameCount: number): void {
    if (this.ordinalScratch.length >= frameCount) return;
    let next = this.ordinalScratch.length;
    while (next < frameCount) next *= 2;
    this.ordinalScratch = new Uint32Array(next);
  }

  private ordinalAt(view: DataView, offset: number): number {
    const messageType = view.getUint8(offset + 2);
    if (
      messageType === BOARD_LINE_DELTA ||
      messageType === BOARD_GENERATION_COMMIT
    ) {
      return BOARD_WIDE_ORDINAL;
    }
    const routeWord32 = view.getUint32(offset + 4, true);
    if (routeWord32 === NULL_BRIDGE_CHANNEL_WORD32) return BOARD_WIDE_ORDINAL;
    return decodeBridgeChannelPackedWord32(
      asBridgeChannelPackedWord32(routeWord32),
    ).bridgeOrdinal4;
  }

  private collectMasks(): number {
    let count = 0;
    for (const mask of this.clients.values()) {
      let seen = false;
      for (let index = 0; index < count; index += 1) {
        if (this.maskScratch[index] === mask) seen = true;
      }
      if (seen) continue;
      if (count === this.maskScratch.length) {
        const next = new Uint32Array(this.maskScratch.length * 2);
        next.set(this.maskScratch);
        this.maskScratch = next;
      }
      this.maskScratch[count] = mask;
      count += 1;
    }
    return count;
  }

  private countIncluded(frameCount: number, mask: number): number {
    let included = 0;
    for (let index = 0; index < frameCount; index += 1) {
      if (this.frameVisible(this.ordinalScratch[index]!, mask)) included += 1;
    }
    return included;
  }

  private frameVisible(ordinal: number, mask: number): boolean {
    if (ordinal === BOARD_WIDE_ORDINAL) return true;
    return (mask & (1 << ordinal)) !== 0;
  }

  private copyIncluded(
    batch: Uint8Array,
    frameCount: number,
    mask: number,
    included: number,
  ): Uint8Array {
    const bytes = included * BOARD_DELTA_FRAME_BYTES;
    if (this.copyScratch.length < bytes) {
      this.copyScratch = new Uint8Array(bytes);
    }
    let cursor = 0;
    for (let index = 0; index < frameCount; index += 1) {
      if (!this.frameVisible(this.ordinalScratch[index]!, mask)) continue;
      this.copyScratch.set(
        batch.subarray(
          index * BOARD_DELTA_FRAME_BYTES,
          (index + 1) * BOARD_DELTA_FRAME_BYTES,
        ),
        cursor,
      );
      cursor += BOARD_DELTA_FRAME_BYTES;
    }
    return this.copyScratch.subarray(0, bytes).slice();
  }
}
