/**
 * Self-healing JSONL stream replay (SportsDesk-local; mirror of dotfiles `plane3-historical-log-replay.ts`).
 */

/** Bun stream chunks may use SharedArrayBuffer-backed views. */
export type JsonlByteBuffer = Uint8Array<ArrayBufferLike>;

export type HistoricalLogReplayResult = {
  recordCount: number;
  corruptedLineSkips: number;
  trailingPartialBytes: number;
};

export type HistoricalLogReplayHandlers = {
  onRecord: (value: unknown, index: number) => void | Promise<void>;
  onCorruptedLine?: (
    error: SyntaxError,
    byteOffsetInStream: number,
  ) => void | Promise<void>;
};

/**
 * Drain an entire byte stream into one contiguous buffer. Chunks must be TypedArrays or
 * ArrayBuffers (same contract as [`Bun.readableStreamToArrayBuffer`](https://bun.com/reference/bun/readableStreamToArrayBuffer)).
 * For large JSONL logs prefer {@link replayHistoricalJsonlStream} (incremental merge + parseChunk).
 */
export async function drainReadableStreamToUint8(
  stream: ReadableStream<JsonlByteBuffer>,
): Promise<JsonlByteBuffer> {
  const ab = await Bun.readableStreamToArrayBuffer(stream);
  return new Uint8Array(ab);
}

export function mergeUint8JsonlChunks(
  buffer: JsonlByteBuffer,
  chunk: JsonlByteBuffer,
): JsonlByteBuffer {
  if (chunk.length === 0) return buffer;
  if (buffer.length === 0) return chunk;
  return Bun.concatArrayBuffers(
    [buffer, chunk],
    buffer.length + chunk.length,
    true,
  );
}

export function carryForwardJsonlBuffer(
  buffer: JsonlByteBuffer,
  result: { read: number },
): JsonlByteBuffer {
  if (result.read <= 0) return buffer;
  return buffer.subarray(result.read);
}

/**
 * Expose only bytes the caller filled (e.g. after `readSync` / `handle.read`). Use with
 * `Bun.allocUnsafe` slabs so the unfilled tail is never passed to parsers or I/O.
 */
export function writtenUint8Prefix(
  buffer: JsonlByteBuffer,
  bytesWritten: number,
): JsonlByteBuffer {
  if (bytesWritten <= 0) return buffer.subarray(0, 0);
  if (bytesWritten > buffer.length) {
    throw new RangeError(
      `writtenUint8Prefix: ${bytesWritten} exceeds buffer length ${buffer.length}`,
    );
  }
  return buffer.subarray(0, bytesWritten);
}

/**
 * First index at or after `fromIndex` once trailing `0x0a` delimiters are skipped. Matches the
 * bet-ticker rule: `parseChunk().read` excludes the record terminator; file offset must not replay it.
 */
export function jsonlAdvancePastLineFeedDelimiters(
  buffer: JsonlByteBuffer,
  fromIndex: number,
  endIndex = buffer.length,
): number {
  let at = fromIndex;
  while (at < endIndex && buffer[at] === 0x0a) at += 1;
  return at;
}

export function skipPoisonJsonlLine(buffer: JsonlByteBuffer): JsonlByteBuffer {
  let at = 0;
  while (at < buffer.length && (buffer[at] === 0x0a || buffer[at] === 0x0d)) {
    at += 1;
  }
  // Bun.indexOfLine is the native readline-without-IO scan; it matches a 0x0a
  // byte search across ill-formed UTF-8 and accepts a numeric or bigint offset.
  const nl = Bun.indexOfLine(buffer, at);
  if (nl < 0) return buffer;
  return buffer.subarray(nl + 1);
}

/**
 * The unparsed tail without the record delimiters `Bun.JSONL.parseChunk` leaves in place: its
 * `read` excludes the terminator, so the leftover buffer is `\n` + the partial record (or just
 * `\n` when the stream ended on a boundary). Counting the delimiter reported 6 bytes for the
 * 5-byte `{"b":` (measured 2026-12-05), which made `trailingPartialBytes` an off-by-the-delimiter
 * measure of the truncated record it names.
 */
function trimJsonlDelimiters(buffer: JsonlByteBuffer): JsonlByteBuffer {
  let start = 0;
  while (
    start < buffer.length &&
    (buffer[start] === 0x0a || buffer[start] === 0x0d)
  ) {
    start += 1;
  }
  let end = buffer.length;
  while (
    end > start &&
    (buffer[end - 1] === 0x0a || buffer[end - 1] === 0x0d)
  ) {
    end -= 1;
  }
  return start === 0 && end === buffer.length
    ? buffer
    : buffer.subarray(start, end);
}

async function drainJsonlParseChunkBuffer(
  buffer: JsonlByteBuffer,
  handlers: HistoricalLogReplayHandlers,
  state: {
    recordCount: number;
    corruptedLineSkips: number;
    streamByteOffset: number;
  },
): Promise<JsonlByteBuffer> {
  let buf = buffer;
  while (buf.length > 0) {
    const result = Bun.JSONL.parseChunk(buf);
    for (const value of result.values) {
      await handlers.onRecord(value, state.recordCount);
      state.recordCount += 1;
    }
    buf = carryForwardJsonlBuffer(buf, result);
    state.streamByteOffset += result.read;

    if (!result.error) break;

    await handlers.onCorruptedLine?.(result.error, state.streamByteOffset);
    state.corruptedLineSkips += 1;

    const beforeSkip = buf.length;
    buf = skipPoisonJsonlLine(buf);
    state.streamByteOffset += beforeSkip - buf.length;
    if (buf.length === beforeSkip) break;
  }
  return buf;
}

export async function replayHistoricalJsonlStream(
  stream: ReadableStream<Uint8Array>,
  handlers: HistoricalLogReplayHandlers,
): Promise<HistoricalLogReplayResult> {
  const state = {
    recordCount: 0,
    corruptedLineSkips: 0,
    streamByteOffset: 0,
  };
  let buffer: JsonlByteBuffer = new Uint8Array(0);

  for await (const chunk of stream) {
    buffer = mergeUint8JsonlChunks(buffer, chunk);
    buffer = await drainJsonlParseChunkBuffer(buffer, handlers, state);
  }

  if (buffer.length > 0) {
    buffer = await drainJsonlParseChunkBuffer(buffer, handlers, state);
  }

  const tail = trimJsonlDelimiters(buffer);
  return {
    recordCount: state.recordCount,
    corruptedLineSkips: state.corruptedLineSkips,
    trailingPartialBytes: tail.length,
  };
}

export async function replayHistoricalJsonlFile(
  path: string,
  handlers: HistoricalLogReplayHandlers,
): Promise<HistoricalLogReplayResult> {
  return replayHistoricalJsonlStream(Bun.file(path).stream(), handlers);
}

/** Drain-only JSONL audit on raw bytes (same parser as Plane 3 replay). */
export async function probeHistoricalJsonlBytes(
  bytes: Uint8Array,
): Promise<HistoricalLogReplayResult> {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
  return replayHistoricalJsonlStream(stream, { onRecord() {} });
}
