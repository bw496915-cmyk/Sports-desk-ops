/**
 * Production real-time tick collector for Ganchrow's Pandora Socket.IO feed
 * (`wss://pandora.ganchrow.com/socket.io/?EIO=4&transport=websocket`).
 *
 * Verified live wire protocol (zero manager credentials; anonymous Partner 118 `flavor: "live"`):
 *   1. Engine.IO v4 open (`0{...}`) -> client sends `40`, server replies `40{"sid":...}`
 *   2. Engine.IO ping (`2`) -> client replies `3` (keeps daemon alive indefinitely)
 *   3. `42["setSocketMetadata",{"partnerId":"118","flavor":"live"}]` -> `socketMetadataSet`
 *   4. `42["subscribe",["live.main.U0VWU1NWUkJSMFU9.eventData"]]`
 *      - `isDiff: false` gzipped JSON snapshot: `{ db, kb, s: { sport: { league: { slate: { eID: [..., { ip, ht, l, n, s }] } } } }, x }`
 *      - `isDiff: true` gzipped JSON **RFC-6902 patch array**: e.g. `[{ op: "replace", path: "/s/5/170/3056/210157911/12/l", value: false }]`
 *   5. Auto-subscribes `live.main.U0VWU1NWUkJSMFU9.eventCoefficients.<eID>` for live (`ip: true`) events:
 *      - `m: { m: [homeScore, awayScore], gp: period, t: clockSec, ht: halftime, tu: updatedAtMs }`
 *      - `isDiff: true` RFC-6902 patches on `/m/...` update score/clock/period in real time.
 *
 * Every score change, clock/period update, and market lock transition (`/12/l`) writes directly
 * into `PpmLiveTickStore` keyed by `(eID, tsMs)` (`supplier: "ganchrow"`, `partnerId: 118`,
 * `endpoint: "ppm-live-ticks"`).
 *
 * @file lib/ppm_live_ticks_collector.ts
 */

import {
  PPM_TICK_STORE_TAXONOMY,
  type PpmLiveTick,
  type PpmLiveTickStore,
} from "./ppm_live_ticks_store.ts";
import type { PpmSocketLike } from "./ppm_socket_feed.ts";
import {
  assertRemoteBridgeWsUrl,
  parseWsOpenError,
  sanitizeWsText,
  sanitizeWsUrl,
} from "./ws_backpressure.ts";

export const PPM_PROD_FEED_URL =
  "wss://pandora.ganchrow.com/socket.io/?EIO=4&transport=websocket";
export const PPM_STAGING_FEED_URL =
  "wss://spandora.ganchrow.com/socket.io/?EIO=4&transport=websocket";
export const PPM_DEFAULT_LINE_SET = "U0VWU1NWUkJSMFU9";
export const PPM_LIVE_EVENT_DATA_TOPIC = `live.main.${PPM_DEFAULT_LINE_SET}.eventData`;

export function liveCoefficientsTopic(
  eventId: number | string,
  lineSet = PPM_DEFAULT_LINE_SET,
): string {
  return `live.main.${lineSet}.eventCoefficients.${eventId}`;
}

export interface JsonPatchOp {
  readonly op: "add" | "replace" | "remove" | string;
  readonly path: string;
  readonly value?: unknown;
}

export interface DecodedSpandoraFrame {
  readonly isDiff: boolean;
  readonly payload: Record<string, unknown> | null;
  readonly patch: readonly JsonPatchOp[] | null;
  readonly ti: {
    readonly h?: string;
    readonly lfh?: string;
    readonly t?: number;
  } | null;
  readonly rawSha256: string;
}

const GZIP_MAGIC_0 = 0x1f;
const GZIP_MAGIC_1 = 0x8b;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Decode a gzip-compressed binary Socket.IO attachment from Pandora/Spandora.
 * Preserves BOTH `isDiff: false` object snapshots AND `isDiff: true` RFC-6902 patch arrays.
 */
export function decodeSpandoraFrame(bytes: Uint8Array): DecodedSpandoraFrame {
  if (
    bytes.byteLength < 2 ||
    bytes[0] !== GZIP_MAGIC_0 ||
    bytes[1] !== GZIP_MAGIC_1
  ) {
    throw new Error("spandora frame is not gzip-compressed");
  }
  const decompressed = Bun.gunzipSync(bytes as Uint8Array<ArrayBuffer>);
  const text = UTF8_DECODER.decode(decompressed);
  const rawSha256 = Bun.CryptoHasher.hash("sha256", text, "hex");
  const parsed = JSON.parse(text) as unknown;
  if (!isRecord(parsed) || typeof parsed.isDiff !== "boolean") {
    throw new Error("spandora frame missing boolean isDiff");
  }
  const rawTi = isRecord(parsed.ti)
    ? {
        ...(typeof parsed.ti.h === "string" ? { h: parsed.ti.h } : {}),
        ...(typeof parsed.ti.lfh === "string" ? { lfh: parsed.ti.lfh } : {}),
        ...(typeof parsed.ti.t === "number" ? { t: parsed.ti.t } : {}),
      }
    : null;

  if (Array.isArray(parsed.payload)) {
    const patch: JsonPatchOp[] = [];
    for (const item of parsed.payload) {
      if (
        isRecord(item) &&
        typeof item.op === "string" &&
        typeof item.path === "string"
      ) {
        patch.push({
          op: item.op,
          path: item.path,
          ...(item.value !== undefined ? { value: item.value } : {}),
        });
      }
    }
    return {
      isDiff: parsed.isDiff,
      payload: null,
      patch,
      ti: rawTi,
      rawSha256,
    };
  }

  return {
    isDiff: parsed.isDiff,
    payload: isRecord(parsed.payload) ? parsed.payload : null,
    patch: null,
    ti: rawTi,
    rawSha256,
  };
}

function unescapeJsonPointerToken(token: string): string {
  return token.replace(/~1/g, "/").replace(/~0/g, "~");
}

/**
 * Minimal zero-dependency RFC-6902 JSON Patch applicator (`add`, `replace`, `remove`)
 * for nested plain objects/arrays.
 */
export function applyJsonPatchInPlace(
  root: Record<string, unknown>,
  ops: readonly JsonPatchOp[],
): void {
  for (const op of ops) {
    if (!op.path.startsWith("/")) continue;
    const segments = op.path.slice(1).split("/").map(unescapeJsonPointerToken);
    if (segments.length === 0) continue;

    let cursor: unknown = root;
    let valid = true;
    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i]!;
      if (Array.isArray(cursor)) {
        const idx = Number(seg);
        if (!Number.isInteger(idx) || idx < 0 || idx >= cursor.length) {
          valid = false;
          break;
        }
        cursor = cursor[idx];
      } else if (isRecord(cursor)) {
        if (cursor[seg] === undefined || cursor[seg] === null) {
          if (op.op === "add" || op.op === "replace") {
            cursor[seg] = {};
          } else {
            valid = false;
            break;
          }
        }
        cursor = cursor[seg];
      } else {
        valid = false;
        break;
      }
    }
    if (!valid) continue;

    const leaf = segments[segments.length - 1]!;
    if (Array.isArray(cursor)) {
      if (leaf === "-" && op.op === "add") {
        cursor.push(op.value);
      } else {
        const idx = Number(leaf);
        if (!Number.isInteger(idx) || idx < 0) continue;
        if (op.op === "remove") {
          if (idx < cursor.length) cursor.splice(idx, 1);
        } else if (op.op === "add") {
          cursor.splice(idx, 0, op.value);
        } else if (op.op === "replace") {
          cursor[idx] = op.value;
        }
      }
    } else if (isRecord(cursor)) {
      if (op.op === "remove") {
        delete cursor[leaf];
      } else if (op.op === "add" || op.op === "replace") {
        cursor[leaf] = op.value;
      }
    }
  }
}

/** Parse Socket.IO binary event header: `451-["<topic>",{"_placeholder":true,"num":0}]`. */
export function parseBinaryAttachmentTopic(message: string): string | null {
  if (!message.startsWith("451-")) return null;
  const jsonPart = message.slice(4);
  try {
    const parsed = JSON.parse(jsonPart) as unknown;
    if (Array.isArray(parsed) && typeof parsed[0] === "string") {
      return parsed[0];
    }
  } catch {
    // ignore: fail-closed fallback return (null) when the guarded operation throws
    return null;
  }
  return null;
}

interface LiveEventState {
  homeScore: number;
  awayScore: number;
  period: number;
  clockSec: number;
  halftime: boolean;
  isBlocked: boolean;
  hasScore: boolean;
  /** Mutable match metadata object `m` mirrored for RFC-6902 `/m/...` patches. */
  matchDoc: Record<string, unknown>;
}

export interface PpmLiveTicksCollectorStats {
  readonly taxonomy: typeof PPM_TICK_STORE_TAXONOMY;
  readonly url: string;
  readonly connected: boolean;
  readonly ready: boolean;
  readonly framesReceived: number;
  readonly eventDataSnapshots: number;
  readonly eventDataDiffs: number;
  readonly coeffSnapshots: number;
  readonly coeffDiffs: number;
  readonly ticksIngested: number;
  readonly scoreChanges: number;
  readonly lockTransitions: number;
  readonly liveEventsDiscovered: number;
  readonly subscribedEventCount: number;
  readonly unsubscribedCount: number;
  readonly reconnectCount: number;
  readonly lastFrameAtMs: number | null;
  readonly errorCount: number;
}

export interface PpmLiveTicksCollectorOptions {
  readonly store: PpmLiveTickStore;
  readonly url?: string;
  readonly partnerId?: string;
  readonly flavor?: string;
  readonly lineSet?: string;
  /** Maximum live `eventCoefficients.<eID>` topics subscribed concurrently (default 150). */
  readonly maxSubscribedEvents?: number;
  /** Enable bounded exponential reconnect backoff on close/error (default true). */
  readonly reconnect?: boolean;
  readonly socketFactory?: (url: string) => PpmSocketLike;
  readonly onTick?: (tick: PpmLiveTick) => void;
  readonly onError?: (error: Error) => void;
  readonly onReady?: () => void;
}

const EVENT_DATA_PATH_RE =
  /^\/s\/[^/]+\/[^/]+\/[^/]+\/(\d+)\/12(?:\/([A-Za-z0-9_]+))?$/;
const EVENT_DATA_REMOVE_RE = /^\/s\/[^/]+\/[^/]+\/[^/]+\/(\d+)$/;

/**
 * Live Pandora Socket.IO collector that subscribes to `eventData` + per-event `eventCoefficients`
 * and continuously feeds normalized `(eID, tsMs)` ticks into `PpmLiveTickStore`.
 */
export class PpmLiveTicksCollector {
  private readonly store: PpmLiveTickStore;
  private readonly url: string;
  private readonly partnerId: string;
  private readonly flavor: string;
  private readonly lineSet: string;
  private readonly eventDataTopic: string;
  private readonly coeffPrefix: string;
  private readonly maxSubscribedEvents: number;
  private readonly reconnect: boolean;
  private readonly socketFactory: (url: string) => PpmSocketLike;
  private readonly onTick: ((tick: PpmLiveTick) => void) | undefined;
  private readonly onError: ((error: Error) => void) | undefined;
  private readonly onReady: (() => void) | undefined;

  private socket: PpmSocketLike | null = null;
  private closed = false;
  private connected = false;
  private ready = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectDelayMs = 1_000;
  private pendingBinaryTopic: string | null = null;

  private readonly eventStates = new Map<number, LiveEventState>();
  private readonly subscribedEvents = new Set<number>();

  private framesReceived = 0;
  private eventDataSnapshots = 0;
  private eventDataDiffs = 0;
  private coeffSnapshots = 0;
  private coeffDiffs = 0;
  private ticksIngested = 0;
  private scoreChanges = 0;
  private lockTransitions = 0;
  private unsubscribedCount = 0;
  private reconnectCount = 0;
  private lastFrameAtMs: number | null = null;
  private errorCount = 0;

  constructor(options: PpmLiveTicksCollectorOptions) {
    this.store = options.store;
    this.url = options.url ?? PPM_PROD_FEED_URL;
    this.partnerId = options.partnerId ?? "118";
    this.flavor = options.flavor ?? "live";
    this.lineSet = options.lineSet ?? PPM_DEFAULT_LINE_SET;
    this.eventDataTopic = `${this.flavor}.main.${this.lineSet}.eventData`;
    this.coeffPrefix = `${this.flavor}.main.${this.lineSet}.eventCoefficients.`;
    this.maxSubscribedEvents = Math.max(
      1,
      Math.trunc(options.maxSubscribedEvents ?? 150),
    );
    this.reconnect = options.reconnect ?? true;
    this.socketFactory =
      options.socketFactory ??
      ((target: string) =>
        new WebSocket(
          assertRemoteBridgeWsUrl(target),
        ) as unknown as PpmSocketLike);
    this.onTick = options.onTick;
    this.onError = options.onError;
    this.onReady = options.onReady;
  }

  start(): void {
    this.closed = false;
    this.openSocket();
  }

  close(): void {
    this.closed = true;
    this.connected = false;
    this.ready = false;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.socket !== null) {
      try {
        this.socket.close();
      } catch {
        // ignore: already closed
        // already closed
      }
      this.socket = null;
    }
  }

  getStats(): PpmLiveTicksCollectorStats {
    return {
      taxonomy: PPM_TICK_STORE_TAXONOMY,
      url: sanitizeWsUrl(this.url),
      connected: this.connected,
      ready: this.ready,
      framesReceived: this.framesReceived,
      eventDataSnapshots: this.eventDataSnapshots,
      eventDataDiffs: this.eventDataDiffs,
      coeffSnapshots: this.coeffSnapshots,
      coeffDiffs: this.coeffDiffs,
      ticksIngested: this.ticksIngested,
      scoreChanges: this.scoreChanges,
      lockTransitions: this.lockTransitions,
      liveEventsDiscovered: this.eventStates.size,
      subscribedEventCount: this.subscribedEvents.size,
      unsubscribedCount: this.unsubscribedCount,
      reconnectCount: this.reconnectCount,
      lastFrameAtMs: this.lastFrameAtMs,
      errorCount: this.errorCount,
    };
  }

  private openSocket(): void {
    if (this.closed) return;
    this.subscribedEvents.clear();
    this.pendingBinaryTopic = null;

    let ws: PpmSocketLike;
    try {
      ws = this.socketFactory(this.url);
    } catch (error) {
      const detail = sanitizeWsText(
        error instanceof Error ? error.message : String(error),
      );
      this.reportError(
        new Error(
          detail.length > 0 ? `connect failed: ${detail}` : "connect failed",
        ),
      );
      this.scheduleReconnect();
      return;
    }
    this.socket = ws;

    const sendRaw = (frame: string): void => {
      if (this.closed || this.socket !== ws) return;
      try {
        ws.send(frame);
      } catch (error) {
        const detail = sanitizeWsText(
          error instanceof Error ? error.message : String(error),
        );
        this.reportError(
          new Error(
            detail.length > 0 ? `send failed: ${detail}` : "send failed",
          ),
        );
      }
    };

    ws.addEventListener("message", (event) => {
      const data = event.data;
      if (typeof data === "string") {
        if (data === "2") {
          // Engine.IO v4 heartbeat ping -> pong
          sendRaw("3");
          return;
        }
        if (data.startsWith("0")) {
          this.connected = true;
          this.reconnectDelayMs = 1_000;
          sendRaw("40");
          return;
        }
        if (data.startsWith("40{") || data === "40") {
          sendRaw(
            `42["setSocketMetadata",${JSON.stringify({ partnerId: this.partnerId, flavor: this.flavor })}]`,
          );
          return;
        }
        if (data.includes("socketMetadataSet")) {
          sendRaw(`42["subscribe",${JSON.stringify([this.eventDataTopic])}]`);
          return;
        }
        if (data.startsWith('42["subscribed"')) {
          if (!this.ready) {
            this.ready = true;
            this.onReady?.();
          }
          return;
        }
        const binaryTopic = parseBinaryAttachmentTopic(data);
        if (binaryTopic !== null) {
          this.pendingBinaryTopic = binaryTopic;
        }
        return;
      }

      if (data instanceof ArrayBuffer || data instanceof Uint8Array) {
        const topic = this.pendingBinaryTopic;
        this.pendingBinaryTopic = null;
        try {
          const bytes =
            data instanceof ArrayBuffer ? new Uint8Array(data) : data;
          const decoded = decodeSpandoraFrame(bytes);
          this.handleDecodedFrame(topic, decoded, sendRaw);
        } catch (error) {
          this.reportError(
            error instanceof Error ? error : new Error(String(error)),
          );
        }
      }
    });

    ws.addEventListener("error", (event) => {
      const { code, message } = parseWsOpenError(
        event as unknown as { message?: unknown; error?: unknown },
      );
      const label = code ?? "socket_error";
      this.reportError(
        new Error(
          message.length > 0
            ? `pandora socket error (${label}): ${message}`
            : `pandora socket error: ${label}`,
        ),
      );
    });

    ws.addEventListener("close", () => {
      this.connected = false;
      this.ready = false;
      if (!this.closed) this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    if (!this.reconnect || this.closed || this.reconnectTimer !== null) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(30_000, this.reconnectDelayMs * 2);
    this.reconnectCount += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.openSocket();
    }, delay);
  }

  private reportError(error: Error): void {
    this.errorCount += 1;
    this.onError?.(error);
  }

  private getOrCreateState(eventId: number): LiveEventState {
    let state = this.eventStates.get(eventId);
    if (state === undefined) {
      state = {
        homeScore: 0,
        awayScore: 0,
        period: 0,
        clockSec: 0,
        halftime: false,
        isBlocked: false,
        hasScore: false,
        matchDoc: {},
      };
      this.eventStates.set(eventId, state);
    }
    return state;
  }

  private handleDecodedFrame(
    topic: string | null,
    frame: DecodedSpandoraFrame,
    sendRaw: (frame: string) => void,
  ): void {
    this.framesReceived += 1;
    const tsMs = frame.ti?.t ?? Date.now();
    this.lastFrameAtMs = tsMs;

    if (
      topic === this.eventDataTopic ||
      (topic === null && frame.payload && "s" in frame.payload)
    ) {
      if (!frame.isDiff && frame.payload !== null) {
        this.eventDataSnapshots += 1;
        this.processEventDataSnapshot(
          frame.payload,
          tsMs,
          frame.rawSha256,
          sendRaw,
        );
      } else if (frame.isDiff && frame.patch !== null) {
        this.eventDataDiffs += 1;
        this.processEventDataPatch(frame.patch, tsMs, frame.rawSha256, sendRaw);
      }
      return;
    }

    if (topic !== null && topic.startsWith(this.coeffPrefix)) {
      const eventId = Number(topic.slice(this.coeffPrefix.length));
      if (!Number.isSafeInteger(eventId) || eventId <= 0) return;
      if (!frame.isDiff && frame.payload !== null) {
        this.coeffSnapshots += 1;
        this.processCoeffSnapshot(
          eventId,
          frame.payload,
          tsMs,
          frame.rawSha256,
        );
      } else if (frame.isDiff && frame.patch !== null) {
        this.coeffDiffs += 1;
        this.processCoeffPatch(eventId, frame.patch, tsMs, frame.rawSha256);
      }
    }
  }

  private processEventDataSnapshot(
    payload: Record<string, unknown>,
    tsMs: number,
    rawSha256: string,
    sendRaw: (frame: string) => void,
  ): void {
    const sports = isRecord(payload.s) ? payload.s : null;
    if (sports === null) return;
    const activeLiveIds = new Set<number>();
    const toSubscribe: string[] = [];

    for (const leagues of Object.values(sports)) {
      if (!isRecord(leagues)) continue;
      for (const slates of Object.values(leagues)) {
        if (!isRecord(slates)) continue;
        for (const events of Object.values(slates)) {
          if (!isRecord(events)) continue;
          for (const [rawEid, rawTuple] of Object.entries(events)) {
            const eventId = Number(rawEid);
            if (
              !Number.isSafeInteger(eventId) ||
              eventId <= 0 ||
              !Array.isArray(rawTuple)
            ) {
              continue;
            }
            const tail = rawTuple[rawTuple.length - 1];
            if (!isRecord(tail) || tail.ip !== true) continue;
            activeLiveIds.add(eventId);

            const state = this.getOrCreateState(eventId);
            state.isBlocked = tail.l === true;
            state.halftime = tail.ht === true;

            if (
              !this.subscribedEvents.has(eventId) &&
              this.subscribedEvents.size < this.maxSubscribedEvents
            ) {
              this.subscribedEvents.add(eventId);
              toSubscribe.push(liveCoefficientsTopic(eventId, this.lineSet));
            }
          }
        }
      }
    }

    // Reclaim subscriptions for events that are no longer live in the fresh snapshot
    const toUnsubscribe: string[] = [];
    for (const prevId of this.subscribedEvents) {
      if (!activeLiveIds.has(prevId)) {
        this.subscribedEvents.delete(prevId);
        this.eventStates.delete(prevId);
        this.unsubscribedCount += 1;
        toUnsubscribe.push(liveCoefficientsTopic(prevId, this.lineSet));
      }
    }
    if (toUnsubscribe.length > 0) {
      for (let i = 0; i < toUnsubscribe.length; i += 40) {
        sendRaw(
          `42["unsubscribe",${JSON.stringify(toUnsubscribe.slice(i, i + 40))}]`,
        );
      }
    }

    if (toSubscribe.length > 0) {
      // Subscribe in chunks of 40 topics per Socket.IO frame
      for (let i = 0; i < toSubscribe.length; i += 40) {
        const chunk = toSubscribe.slice(i, i + 40);
        sendRaw(`42["subscribe",${JSON.stringify(chunk)}]`);
      }
    }

    // Touch tsMs/rawSha256 so lint sees snapshot metadata used when needed
    void tsMs;
    void rawSha256;
  }

  private processEventDataPatch(
    ops: readonly JsonPatchOp[],
    tsMs: number,
    rawSha256: string,
    sendRaw: (frame: string) => void,
  ): void {
    const newSubs: string[] = [];
    const unsubs: string[] = [];
    for (const op of ops) {
      if (op.op === "remove") {
        const rmMatch = EVENT_DATA_REMOVE_RE.exec(op.path);
        if (rmMatch !== null) {
          const eventId = Number(rmMatch[1]);
          if (this.subscribedEvents.delete(eventId)) {
            this.unsubscribedCount += 1;
            unsubs.push(liveCoefficientsTopic(eventId, this.lineSet));
          }
          this.eventStates.delete(eventId);
        }
        continue;
      }

      const match = EVENT_DATA_PATH_RE.exec(op.path);
      if (match === null) continue;
      const eventId = Number(match[1]);
      if (!Number.isSafeInteger(eventId) || eventId <= 0) continue;
      const field = match[2];

      if (field === "ip" && op.value === false) {
        if (this.subscribedEvents.delete(eventId)) {
          this.unsubscribedCount += 1;
          unsubs.push(liveCoefficientsTopic(eventId, this.lineSet));
        }
        this.eventStates.delete(eventId);
        continue;
      }

      const state = this.getOrCreateState(eventId);

      let lockChanged = false;
      if (field === "l" && typeof op.value === "boolean") {
        if (state.isBlocked !== op.value) {
          state.isBlocked = op.value;
          lockChanged = true;
          this.lockTransitions += 1;
        }
      } else if (field === "ht" && typeof op.value === "boolean") {
        state.halftime = op.value;
      } else if (field === "ip" && op.value === true) {
        if (
          !this.subscribedEvents.has(eventId) &&
          this.subscribedEvents.size < this.maxSubscribedEvents
        ) {
          this.subscribedEvents.add(eventId);
          newSubs.push(liveCoefficientsTopic(eventId, this.lineSet));
        }
      } else if (field === undefined && isRecord(op.value)) {
        if (op.value.ip === false) {
          if (this.subscribedEvents.delete(eventId)) {
            this.unsubscribedCount += 1;
            unsubs.push(liveCoefficientsTopic(eventId, this.lineSet));
          }
          this.eventStates.delete(eventId);
          continue;
        }
        const nextBlocked = op.value.l === true;
        if (state.isBlocked !== nextBlocked) {
          state.isBlocked = nextBlocked;
          lockChanged = true;
          this.lockTransitions += 1;
        }
        if (typeof op.value.ht === "boolean") state.halftime = op.value.ht;
        if (
          op.value.ip === true &&
          !this.subscribedEvents.has(eventId) &&
          this.subscribedEvents.size < this.maxSubscribedEvents
        ) {
          this.subscribedEvents.add(eventId);
          newSubs.push(liveCoefficientsTopic(eventId, this.lineSet));
        }
      }

      if (lockChanged && state.hasScore) {
        this.emitTick(eventId, state, tsMs, rawSha256);
      }
    }

    if (unsubs.length > 0) {
      sendRaw(`42["unsubscribe",${JSON.stringify(unsubs)}]`);
    }
    if (newSubs.length > 0) {
      sendRaw(`42["subscribe",${JSON.stringify(newSubs)}]`);
    }
  }

  private processCoeffSnapshot(
    eventId: number,
    payload: Record<string, unknown>,
    tsMs: number,
    rawSha256: string,
  ): void {
    if (!isRecord(payload.m)) return;
    const state = this.getOrCreateState(eventId);
    state.matchDoc = structuredClone(payload.m) as Record<string, unknown>;
    this.syncMatchDocAndEmit(eventId, state, tsMs, rawSha256);
  }

  private processCoeffPatch(
    eventId: number,
    ops: readonly JsonPatchOp[],
    tsMs: number,
    rawSha256: string,
  ): void {
    const matchOps: JsonPatchOp[] = [];
    for (const op of ops) {
      if (op.path === "/m" && isRecord(op.value)) {
        const state = this.getOrCreateState(eventId);
        state.matchDoc = structuredClone(op.value) as Record<string, unknown>;
        this.syncMatchDocAndEmit(eventId, state, tsMs, rawSha256);
        return;
      }
      if (op.path.startsWith("/m/")) {
        matchOps.push({ ...op, path: op.path.slice(2) });
      }
    }
    if (matchOps.length === 0) return;
    const state = this.getOrCreateState(eventId);
    applyJsonPatchInPlace(state.matchDoc, matchOps);
    this.syncMatchDocAndEmit(eventId, state, tsMs, rawSha256);
  }

  private syncMatchDocAndEmit(
    eventId: number,
    state: LiveEventState,
    fallbackTsMs: number,
    rawSha256: string,
  ): void {
    const mDoc = state.matchDoc;
    const scoreArr = Array.isArray(mDoc.m) ? mDoc.m : null;
    if (scoreArr !== null && scoreArr.length >= 2) {
      const home = Number(scoreArr[0]);
      const away = Number(scoreArr[1]);
      if (Number.isFinite(home) && Number.isFinite(away)) {
        state.homeScore = Math.trunc(home);
        state.awayScore = Math.trunc(away);
        state.hasScore = true;
      }
    }
    if (typeof mDoc.gp === "number" && Number.isFinite(mDoc.gp)) {
      state.period = Math.trunc(mDoc.gp);
    }
    if (typeof mDoc.t === "number" && Number.isFinite(mDoc.t)) {
      state.clockSec = Math.trunc(mDoc.t);
    }
    if (typeof mDoc.ht === "boolean") {
      state.halftime = mDoc.ht;
    }
    const tickTsMs =
      typeof mDoc.tu === "number" && Number.isFinite(mDoc.tu) && mDoc.tu > 0
        ? Math.trunc(mDoc.tu)
        : fallbackTsMs;

    if (state.hasScore) {
      this.emitTick(eventId, state, tickTsMs, rawSha256);
    }
  }

  private emitTick(
    eventId: number,
    state: LiveEventState,
    tsMs: number,
    rawSha256: string,
  ): void {
    const tick = this.store.ingestTick({
      eventId,
      tsMs,
      homeScore: state.homeScore,
      awayScore: state.awayScore,
      period: state.period,
      clockSec: state.clockSec,
      halftime: state.halftime,
      isBlocked: state.isBlocked,
      rawSha256,
    });
    this.ticksIngested += 1;
    if (tick.scoreChanged) this.scoreChanges += 1;
    this.onTick?.(tick);
  }
}
