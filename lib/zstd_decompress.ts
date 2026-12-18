/**
 * Zero-dependency pure-TypeScript RFC 8878 Zstandard frame & block decoder.
 *
 * Designed to run identically in Bun and Cloudflare Workers (`workerd`), where
 * neither `DecompressionStream("zstd")` nor `node:zlib.zstdDecompressSync` is
 * guaranteed across runtimes. Enforces strict bounds and fails closed with
 * `ZstdDecodeError` on malformed frames, unsupported dictionary frames, or
 * decompression bombs.
 *
 * @file lib/zstd_decompress.ts
 */

export type ZstdDecodeErrorCode =
  | "ERR_ZSTD_INVALID_FRAME"
  | "ERR_ZSTD_UNSUPPORTED"
  | "ERR_ZSTD_LIMIT_EXCEEDED";

export class ZstdDecodeError extends Error {
  readonly code: ZstdDecodeErrorCode;

  constructor(
    code: ZstdDecodeErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ZstdDecodeError";
    this.code = code;
  }
}

const ZSTD_MAGIC = 0xfd2fb528;
const ZSTD_SKIPPABLE_MAGIC_MIN = 0x184d2a50;
const ZSTD_SKIPPABLE_MAGIC_MAX = 0x184d2a5f;

const DEFAULT_MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
const MAX_BLOCK_DECOMPRESSED_BYTES = 128 * 1024;
const MAX_WINDOW_BYTES = 128 * 1024 * 1024;

const DICT_ID_BYTES = [0, 1, 2, 4] as const;

// RFC 8878 Section 3.1.1.3.2.1 — Literals Length codes 0..35
const LL_BASE = new Uint32Array([
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 18, 20, 22, 24, 28,
  32, 40, 48, 64, 128, 256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536,
]);
const LL_EXTRA_BITS = new Uint8Array([
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 3, 3, 4, 6,
  7, 8, 9, 10, 11, 12, 13, 14, 15, 16,
]);

// RFC 8878 Section 3.1.1.3.2.1 — Match Length codes 0..52
const ML_BASE = new Uint32Array([
  3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23,
  24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 37, 39, 41, 43, 47, 51, 59,
  67, 83, 99, 131, 259, 515, 1027, 2051, 4099, 8195, 16387, 32771, 65539,
]);
const ML_EXTRA_BITS = new Uint8Array([
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 3, 3, 4, 4, 5, 7, 8, 9, 10, 11, 12, 13, 14,
  15, 16,
]);

// RFC 8878 Appendix A — Predefined FSE distributions
const PREDEFINED_LL_NORM = new Int16Array([
  4, 3, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2, 2, 2, 3,
  2, 1, 1, 1, 1, 1, -1, -1, -1, -1,
]);
const PREDEFINED_OF_NORM = new Int16Array([
  1, 1, 1, 1, 1, 1, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, -1,
  -1, -1, -1, -1,
]);
const PREDEFINED_ML_NORM = new Int16Array([
  1, 4, 3, 2, 2, 2, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
  1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, -1, -1, -1, -1,
  -1, -1, -1,
]);

interface FseTable {
  readonly accuracyLog: number;
  readonly symbol: Uint8Array;
  readonly numBits: Uint8Array;
  readonly newStateBase: Uint16Array;
}

interface HuffmanTable {
  readonly maxBits: number;
  readonly symbol: Uint8Array;
  readonly nbBits: Uint8Array;
}

function readU32LE(buf: Uint8Array, pos: number): number {
  return (
    ((buf[pos]! |
      (buf[pos + 1]! << 8) |
      (buf[pos + 2]! << 16) |
      (buf[pos + 3]! << 24)) >>>
      0)
  );
}

function buildFseTable(
  normalized: Int16Array,
  accuracyLog: number,
  maxSymbol: number,
): FseTable {
  const tableSize = 1 << accuracyLog;
  const tableMask = tableSize - 1;
  const symbol = new Uint8Array(tableSize);
  const numBits = new Uint8Array(tableSize);
  const newStateBase = new Uint16Array(tableSize);
  const symbolNext = new Uint16Array(maxSymbol + 1);

  let highThreshold = tableSize;
  const symbolCount = Math.min(normalized.length, maxSymbol + 1);

  for (let s = 0; s < symbolCount; s += 1) {
    const prob = normalized[s]!;
    if (prob === -1) {
      highThreshold -= 1;
      symbol[highThreshold] = s;
      symbolNext[s] = 1;
    } else if (prob > 0) {
      symbolNext[s] = prob;
    }
  }

  let position = 0;
  const step = (tableSize >>> 1) + (tableSize >>> 3) + 3;
  for (let s = 0; s < symbolCount; s += 1) {
    const prob = normalized[s]!;
    if (prob <= 0) continue;
    for (let i = 0; i < prob; i += 1) {
      symbol[position] = s;
      do {
        position = (position + step) & tableMask;
      } while (position >= highThreshold);
    }
  }

  if (position !== 0) {
    throw new ZstdDecodeError(
      "ERR_ZSTD_INVALID_FRAME",
      "FSE normalized frequencies do not sum to table size",
    );
  }

  for (let state = 0; state < tableSize; state += 1) {
    const sym = symbol[state]!;
    const nextState = symbolNext[sym]!;
    symbolNext[sym] = nextState + 1;
    const nb = accuracyLog - (31 - Math.clz32(nextState));
    numBits[state] = nb;
    newStateBase[state] = (nextState << nb) - tableSize;
  }

  return { accuracyLog, symbol, numBits, newStateBase };
}

function buildRleFseTable(singleSymbol: number): FseTable {
  return {
    accuracyLog: 0,
    symbol: new Uint8Array([singleSymbol]),
    numBits: new Uint8Array([0]),
    newStateBase: new Uint16Array([0]),
  };
}

const PREDEFINED_LL_TABLE = buildFseTable(PREDEFINED_LL_NORM, 6, 35);
const PREDEFINED_OF_TABLE = buildFseTable(PREDEFINED_OF_NORM, 5, 28);
const PREDEFINED_ML_TABLE = buildFseTable(PREDEFINED_ML_NORM, 6, 52);

function parseFseDistribution(
  src: Uint8Array,
  startPos: number,
  endPos: number,
  maxSymbolLimit: number,
  maxAccuracyLog: number,
): { readonly table: FseTable; readonly bytesRead: number } {
  if (startPos >= endPos) {
    throw new ZstdDecodeError(
      "ERR_ZSTD_INVALID_FRAME",
      "truncated FSE distribution header",
    );
  }

  let bytePos = startPos;
  let bitContainer = 0;
  let bitCount = 0;

  const ensureBits = (needed: number): void => {
    while (bitCount < needed && bytePos < endPos) {
      bitContainer |= src[bytePos]! << bitCount;
      bytePos += 1;
      bitCount += 8;
    }
  };

  ensureBits(4);
  if (bitCount < 4) {
    throw new ZstdDecodeError(
      "ERR_ZSTD_INVALID_FRAME",
      "truncated FSE accuracy log",
    );
  }
  const accuracyLog = (bitContainer & 0xf) + 5;
  if (accuracyLog > maxAccuracyLog) {
    throw new ZstdDecodeError(
      "ERR_ZSTD_INVALID_FRAME",
      `FSE accuracyLog ${accuracyLog} exceeds limit ${maxAccuracyLog}`,
    );
  }
  bitContainer >>>= 4;
  bitCount -= 4;

  const tableSize = 1 << accuracyLog;
  let remaining = tableSize + 1;
  let threshold = tableSize;
  let nbBits = accuracyLog + 1;
  let symbolIdx = 0;
  let previousZero = false;
  const normalized = new Int16Array(maxSymbolLimit + 1);

  while (remaining > 1 && symbolIdx <= maxSymbolLimit) {
    if (previousZero) {
      let repeat = 0;
      let chunk = 0;
      do {
        ensureBits(2);
        if (bitCount < 2) {
          throw new ZstdDecodeError(
            "ERR_ZSTD_INVALID_FRAME",
            "truncated FSE zero-run length",
          );
        }
        chunk = bitContainer & 3;
        bitContainer >>>= 2;
        bitCount -= 2;
        repeat += chunk;
      } while (chunk === 3);
      symbolIdx += repeat;
      previousZero = false;
      if (symbolIdx > maxSymbolLimit) break;
    }

    const max = 2 * threshold - 1 - remaining;
    ensureBits(nbBits);
    if (bitCount < nbBits - 1) {
      throw new ZstdDecodeError(
        "ERR_ZSTD_INVALID_FRAME",
        "truncated FSE symbol probability",
      );
    }

    let val: number;
    const lowMask = (1 << (nbBits - 1)) - 1;
    if ((bitContainer & lowMask) < max) {
      val = bitContainer & lowMask;
      bitContainer >>>= nbBits - 1;
      bitCount -= nbBits - 1;
    } else {
      if (bitCount < nbBits) {
        throw new ZstdDecodeError(
          "ERR_ZSTD_INVALID_FRAME",
          "truncated FSE extended symbol probability",
        );
      }
      val = bitContainer & ((1 << nbBits) - 1);
      if (val >= threshold) {
        val -= max;
      }
      bitContainer >>>= nbBits;
      bitCount -= nbBits;
    }

    const prob = val - 1;
    remaining -= prob < 0 ? 1 : prob;
    normalized[symbolIdx] = prob;
    symbolIdx += 1;
    previousZero = prob === 0;

    while (remaining < threshold) {
      nbBits -= 1;
      threshold >>>= 1;
    }
  }

  if (remaining !== 1) {
    throw new ZstdDecodeError(
      "ERR_ZSTD_INVALID_FRAME",
      `invalid FSE distribution sum (remaining=${remaining})`,
    );
  }

  const unusedBytes = bitCount >> 3;
  const totalBytesRead = bytePos - unusedBytes - startPos;
  const trimmed = normalized.subarray(0, symbolIdx);
  const table = buildFseTable(trimmed, accuracyLog, Math.max(0, symbolIdx - 1));
  return { table, bytesRead: totalBytesRead };
}

/**
 * Backward MSB-first bit reader (RFC 8878 Section 4.1.1 / 4.2.2).
 *
 * Bits inside the stream are read backward from the sentinel `1` bit in the
 * final byte toward index 0. `totalBitsRemaining` tracks the unread payload bits
 * (excluding padding after the sentinel bit).
 */
class BackwardBitReader {
  private readonly src: Uint8Array;
  private readonly start: number;
  private bytePos: number;
  private bitBuf: number;
  private bitPos: number;
  private totalBitsRemaining: number;

  constructor(src: Uint8Array, start: number, end: number) {
    if (end <= start) {
      throw new ZstdDecodeError(
        "ERR_ZSTD_INVALID_FRAME",
        "empty backward bitstream",
      );
    }
    const lastByte = src[end - 1]!;
    if (lastByte === 0) {
      throw new ZstdDecodeError(
        "ERR_ZSTD_INVALID_FRAME",
        "backward bitstream missing end-of-stream sentinel bit",
      );
    }
    const paddingBits = 8 - (31 - Math.clz32(lastByte));
    this.src = src;
    this.start = start;
    this.bytePos = end - 1;
    this.bitBuf = lastByte;
    this.bitPos = 8 - paddingBits;
    this.totalBitsRemaining = (end - start) * 8 - paddingBits;
  }

  get remainingBits(): number {
    return this.totalBitsRemaining;
  }

  get exhausted(): boolean {
    return this.totalBitsRemaining <= 0;
  }

  /**
   * Read `count` bits (`0 <= count <= 24`) MSB-first from the backward stream.
   * Zero-pads beyond the start of the stream ONLY when `allowZeroPad` is true
   * (used strictly for Huffman lookahead peeking).
   */
  readBits(count: number, allowZeroPad = false): number {
    if (count === 0) return 0;
    if (!allowZeroPad && count > this.totalBitsRemaining) {
      throw new ZstdDecodeError(
        "ERR_ZSTD_INVALID_FRAME",
        `backward bitstream underflow (need ${count}, have ${this.totalBitsRemaining})`,
      );
    }
    while (this.bitPos < count && this.bytePos > this.start) {
      this.bytePos -= 1;
      this.bitBuf = (this.bitBuf << 8) | this.src[this.bytePos]!;
      this.bitPos += 8;
    }

    if (this.bitPos >= count) {
      const shift = this.bitPos - count;
      const val = (this.bitBuf >>> shift) & ((1 << count) - 1);
      this.bitPos = shift;
      this.totalBitsRemaining -= count;
      return val;
    }

    // Only reachable when allowZeroPad is true near end of Huffman stream
    const available = Math.max(0, this.bitPos);
    const missing = count - available;
    const val =
      available > 0
        ? (this.bitBuf & ((1 << available) - 1)) << missing
        : 0;
    this.bitPos = 0;
    this.totalBitsRemaining = Math.max(0, this.totalBitsRemaining - count);
    return val;
  }

  /** Read up to 31 bits safely without signed 32-bit shift overflow. */
  readExtraOffsetBits(count: number): number {
    if (count <= 24) return this.readBits(count);
    const hi = this.readBits(count - 16);
    const lo = this.readBits(16);
    return hi * 65536 + lo;
  }

  peekBits(count: number): number {
    if (count === 0) return 0;
    while (this.bitPos < count && this.bytePos > this.start) {
      this.bytePos -= 1;
      this.bitBuf = (this.bitBuf << 8) | this.src[this.bytePos]!;
      this.bitPos += 8;
    }
    if (this.bitPos >= count) {
      return (this.bitBuf >>> (this.bitPos - count)) & ((1 << count) - 1);
    }
    const missing = count - this.bitPos;
    return ((this.bitBuf & ((1 << this.bitPos) - 1)) << missing) >>> 0;
  }

  consumeBits(count: number): void {
    if (count === 0) return;
    if (count > this.totalBitsRemaining) {
      throw new ZstdDecodeError(
        "ERR_ZSTD_INVALID_FRAME",
        `backward bitstream consume underflow (need ${count}, have ${this.totalBitsRemaining})`,
      );
    }
    this.bitPos -= count;
    this.totalBitsRemaining -= count;
  }
}

function buildHuffmanTableFromWeights(weights: Uint8Array): HuffmanTable {
  const numInput = weights.length;
  if (numInput === 0 || numInput > 255) {
    throw new ZstdDecodeError(
      "ERR_ZSTD_INVALID_FRAME",
      `invalid Huffman symbol count: ${numInput}`,
    );
  }

  let weightSum = 0;
  for (let i = 0; i < numInput; i += 1) {
    const w = weights[i]!;
    if (w > 11) {
      throw new ZstdDecodeError(
        "ERR_ZSTD_INVALID_FRAME",
        `Huffman weight ${w} exceeds max 11`,
      );
    }
    if (w > 0) {
      weightSum += 1 << (w - 1);
    }
  }

  if (weightSum === 0) {
    throw new ZstdDecodeError(
      "ERR_ZSTD_INVALID_FRAME",
      "Huffman weights sum to zero",
    );
  }

  const maxBits = 31 - Math.clz32(weightSum) + 1;
  if (maxBits > 11) {
    throw new ZstdDecodeError(
      "ERR_ZSTD_INVALID_FRAME",
      `Huffman maxBits ${maxBits} exceeds max 11`,
    );
  }

  const tableSize = 1 << maxBits;
  const leftover = tableSize - weightSum;
  if (leftover <= 0 || (leftover & (leftover - 1)) !== 0) {
    throw new ZstdDecodeError(
      "ERR_ZSTD_INVALID_FRAME",
      `invalid Huffman weight leftover ${leftover}`,
    );
  }

  const lastWeight = 31 - Math.clz32(leftover) + 1;
  const allWeights = new Uint8Array(numInput + 1);
  allWeights.set(weights, 0);
  allWeights[numInput] = lastWeight;

  const symbol = new Uint8Array(tableSize);
  const nbBits = new Uint8Array(tableSize);

  let code = 0;
  for (let w = 1; w <= maxBits; w += 1) {
    const len = maxBits + 1 - w;
    const span = 1 << (w - 1);
    for (let sym = 0; sym < allWeights.length; sym += 1) {
      if (allWeights[sym] !== w) continue;
      if (code + span > tableSize) {
        throw new ZstdDecodeError(
          "ERR_ZSTD_INVALID_FRAME",
          "Huffman table overflow while assigning canonical codes",
        );
      }
      symbol.fill(sym, code, code + span);
      nbBits.fill(len, code, code + span);
      code += span;
    }
  }

  if (code !== tableSize) {
    throw new ZstdDecodeError(
      "ERR_ZSTD_INVALID_FRAME",
      `incomplete Huffman table (${code} !== ${tableSize})`,
    );
  }

  return { maxBits, symbol, nbBits };
}

function decodeFseHuffmanWeights(
  src: Uint8Array,
  startPos: number,
  compressedSize: number,
): Uint8Array {
  const endPos = startPos + compressedSize;
  if (endPos > src.length) {
    throw new ZstdDecodeError(
      "ERR_ZSTD_INVALID_FRAME",
      "truncated FSE-compressed Huffman weights",
    );
  }
  const { table, bytesRead } = parseFseDistribution(src, startPos, endPos, 255, 6);
  const streamStart = startPos + bytesRead;
  if (streamStart >= endPos) {
    throw new ZstdDecodeError(
      "ERR_ZSTD_INVALID_FRAME",
      "missing bitstream for FSE Huffman weights",
    );
  }

  const reader = new BackwardBitReader(src, streamStart, endPos);
  let state1 = reader.readBits(table.accuracyLog);
  let state2 = reader.readBits(table.accuracyLog);

  const weights = new Uint8Array(256);
  let count = 0;

  while (count < 255) {
    weights[count++] = table.symbol[state1]!;
    const nb1 = table.numBits[state1]!;
    if (reader.remainingBits < nb1) {
      if (count < 255) {
        weights[count++] = table.symbol[state2]!;
      }
      break;
    }
    state1 = table.newStateBase[state1]! + reader.readBits(nb1);

    if (count >= 255) break;
    weights[count++] = table.symbol[state2]!;
    const nb2 = table.numBits[state2]!;
    if (reader.remainingBits < nb2) {
      if (count < 255) {
        weights[count++] = table.symbol[state1]!;
      }
      break;
    }
    state2 = table.newStateBase[state2]! + reader.readBits(nb2);
  }

  return weights.subarray(0, count);
}

function decodeHuffmanHeader(
  src: Uint8Array,
  startPos: number,
  blockEnd: number,
): { readonly table: HuffmanTable; readonly bytesRead: number } {
  if (startPos >= blockEnd) {
    throw new ZstdDecodeError(
      "ERR_ZSTD_INVALID_FRAME",
      "missing Huffman header byte",
    );
  }
  const headerByte = src[startPos]!;
  if (headerByte < 128) {
    if (startPos + 1 + headerByte > blockEnd) {
      throw new ZstdDecodeError(
        "ERR_ZSTD_INVALID_FRAME",
        "truncated FSE Huffman header",
      );
    }
    const weights = decodeFseHuffmanWeights(src, startPos + 1, headerByte);
    return {
      table: buildHuffmanTableFromWeights(weights),
      bytesRead: 1 + headerByte,
    };
  }

  const numWeights = headerByte - 127;
  const packedBytes = (numWeights + 1) >> 1;
  if (startPos + 1 + packedBytes > blockEnd) {
    throw new ZstdDecodeError(
      "ERR_ZSTD_INVALID_FRAME",
      "truncated direct Huffman weights",
    );
  }
  const weights = new Uint8Array(numWeights);
  for (let i = 0; i < numWeights; i += 1) {
    const byteVal = src[startPos + 1 + (i >> 1)]!;
    weights[i] = (i & 1) === 0 ? byteVal >>> 4 : byteVal & 0xf;
  }
  return {
    table: buildHuffmanTableFromWeights(weights),
    bytesRead: 1 + packedBytes,
  };
}

function decodeHuffmanStream(
  src: Uint8Array,
  start: number,
  end: number,
  table: HuffmanTable,
  out: Uint8Array,
  outOffset: number,
  expectedLength: number,
): void {
  const reader = new BackwardBitReader(src, start, end);
  const maxBits = table.maxBits;
  const symTable = table.symbol;
  const bitsTable = table.nbBits;

  for (let i = 0; i < expectedLength; i += 1) {
    const peek = reader.peekBits(maxBits);
    const sym = symTable[peek]!;
    const nb = bitsTable[peek]!;
    reader.consumeBits(nb);
    out[outOffset + i] = sym;
  }
  if (reader.remainingBits !== 0) {
    throw new ZstdDecodeError(
      "ERR_ZSTD_INVALID_FRAME",
      `Huffman stream trailing bits (${reader.remainingBits})`,
    );
  }
}

interface BlockState {
  huffmanTable: HuffmanTable | null;
  llTable: FseTable | null;
  ofTable: FseTable | null;
  mlTable: FseTable | null;
  rep1: number;
  rep2: number;
  rep3: number;
}

function decodeLiteralsSection(
  src: Uint8Array,
  pos: number,
  blockEnd: number,
  state: BlockState,
): { readonly literals: Uint8Array; readonly nextPos: number } {
  if (pos >= blockEnd) {
    throw new ZstdDecodeError(
      "ERR_ZSTD_INVALID_FRAME",
      "truncated compressed block (missing literals header)",
    );
  }
  const b0 = src[pos]!;
  const litType = b0 & 3;
  const sizeFormat = (b0 >> 2) & 3;

  if (litType === 0 || litType === 1) {
    let regenSize: number;
    let hdrBytes: number;
    if (sizeFormat === 0 || sizeFormat === 2) {
      regenSize = b0 >>> 3;
      hdrBytes = 1;
    } else if (sizeFormat === 1) {
      if (pos + 2 > blockEnd) {
        throw new ZstdDecodeError(
          "ERR_ZSTD_INVALID_FRAME",
          "truncated 2-byte literals header",
        );
      }
      regenSize = (b0 >>> 4) + (src[pos + 1]! << 4);
      hdrBytes = 2;
    } else {
      if (pos + 3 > blockEnd) {
        throw new ZstdDecodeError(
          "ERR_ZSTD_INVALID_FRAME",
          "truncated 3-byte literals header",
        );
      }
      regenSize =
        (b0 >>> 4) + (src[pos + 1]! << 4) + (src[pos + 2]! << 12);
      hdrBytes = 3;
    }
    const dataStart = pos + hdrBytes;
    if (litType === 0) {
      if (dataStart + regenSize > blockEnd) {
        throw new ZstdDecodeError(
          "ERR_ZSTD_INVALID_FRAME",
          "truncated raw literals payload",
        );
      }
      return {
        literals: src.subarray(dataStart, dataStart + regenSize),
        nextPos: dataStart + regenSize,
      };
    }
    if (dataStart >= blockEnd) {
      throw new ZstdDecodeError(
        "ERR_ZSTD_INVALID_FRAME",
        "truncated RLE literal byte",
      );
    }
    const literals = new Uint8Array(regenSize);
    literals.fill(src[dataStart]!);
    return { literals, nextPos: dataStart + 1 };
  }

  // Compressed (2) or Treeless (3) Huffman literals
  let hdrBytes: number;
  let regenSize: number;
  let compSize: number;
  const fourStreams = sizeFormat !== 0;

  if (sizeFormat === 0 || sizeFormat === 1) {
    if (pos + 3 > blockEnd) {
      throw new ZstdDecodeError(
        "ERR_ZSTD_INVALID_FRAME",
        "truncated 3-byte compressed literals header",
      );
    }
    const val = b0 | (src[pos + 1]! << 8) | (src[pos + 2]! << 16);
    regenSize = (val >>> 4) & 0x3ff;
    compSize = val >>> 14;
    hdrBytes = 3;
  } else if (sizeFormat === 2) {
    if (pos + 4 > blockEnd) {
      throw new ZstdDecodeError(
        "ERR_ZSTD_INVALID_FRAME",
        "truncated 4-byte compressed literals header",
      );
    }
    const val = readU32LE(src, pos);
    regenSize = (val >>> 4) & 0x3fff;
    compSize = val >>> 18;
    hdrBytes = 4;
  } else {
    if (pos + 5 > blockEnd) {
      throw new ZstdDecodeError(
        "ERR_ZSTD_INVALID_FRAME",
        "truncated 5-byte compressed literals header",
      );
    }
    const val = readU32LE(src, pos);
    regenSize = (val >>> 4) & 0x3ffff;
    compSize = (val >>> 22) + (src[pos + 4]! << 10);
    hdrBytes = 5;
  }

  let cursor = pos + hdrBytes;
  const payloadEnd = cursor + compSize;
  if (payloadEnd > blockEnd) {
    throw new ZstdDecodeError(
      "ERR_ZSTD_INVALID_FRAME",
      "compressed literals payload exceeds block bounds",
    );
  }

  let hufTable: HuffmanTable;
  if (litType === 2) {
    const parsed = decodeHuffmanHeader(src, cursor, payloadEnd);
    hufTable = parsed.table;
    state.huffmanTable = hufTable;
    cursor += parsed.bytesRead;
  } else {
    if (state.huffmanTable === null) {
      throw new ZstdDecodeError(
        "ERR_ZSTD_INVALID_FRAME",
        "treeless literals block references missing prior Huffman table",
      );
    }
    hufTable = state.huffmanTable;
  }

  const out = new Uint8Array(regenSize);
  if (!fourStreams) {
    decodeHuffmanStream(src, cursor, payloadEnd, hufTable, out, 0, regenSize);
    return { literals: out, nextPos: payloadEnd };
  }

  if (cursor + 6 > payloadEnd) {
    throw new ZstdDecodeError(
      "ERR_ZSTD_INVALID_FRAME",
      "truncated 4-stream Huffman jump table",
    );
  }
  const s1Size = src[cursor]! | (src[cursor + 1]! << 8);
  const s2Size = src[cursor + 2]! | (src[cursor + 3]! << 8);
  const s3Size = src[cursor + 4]! | (src[cursor + 5]! << 8);
  const s1Start = cursor + 6;
  const s2Start = s1Start + s1Size;
  const s3Start = s2Start + s2Size;
  const s4Start = s3Start + s3Size;
  if (s4Start > payloadEnd) {
    throw new ZstdDecodeError(
      "ERR_ZSTD_INVALID_FRAME",
      "4-stream Huffman jump table exceeds compressed size",
    );
  }

  const segSize = Math.floor((regenSize + 3) / 4);
  const seg4Size = regenSize - 3 * segSize;
  if (seg4Size < 0) {
    throw new ZstdDecodeError(
      "ERR_ZSTD_INVALID_FRAME",
      "invalid 4-stream literals segment sizing",
    );
  }

  decodeHuffmanStream(src, s1Start, s2Start, hufTable, out, 0, segSize);
  decodeHuffmanStream(src, s2Start, s3Start, hufTable, out, segSize, segSize);
  decodeHuffmanStream(
    src,
    s3Start,
    s4Start,
    hufTable,
    out,
    segSize * 2,
    segSize,
  );
  decodeHuffmanStream(
    src,
    s4Start,
    payloadEnd,
    hufTable,
    out,
    segSize * 3,
    seg4Size,
  );

  return { literals: out, nextPos: payloadEnd };
}

function resolveSequenceTable(
  src: Uint8Array,
  pos: number,
  blockEnd: number,
  mode: number,
  predefined: FseTable,
  previous: FseTable | null,
  maxSymbol: number,
  maxAccuracyLog: number,
  kind: string,
): { readonly table: FseTable; readonly nextPos: number } {
  if (mode === 0) return { table: predefined, nextPos: pos };
  if (mode === 1) {
    if (pos >= blockEnd) {
      throw new ZstdDecodeError(
        "ERR_ZSTD_INVALID_FRAME",
        `truncated ${kind} RLE mode symbol`,
      );
    }
    const sym = src[pos]!;
    if (sym > maxSymbol) {
      throw new ZstdDecodeError(
        "ERR_ZSTD_INVALID_FRAME",
        `${kind} RLE symbol ${sym} exceeds ${maxSymbol}`,
      );
    }
    return { table: buildRleFseTable(sym), nextPos: pos + 1 };
  }
  if (mode === 2) {
    const parsed = parseFseDistribution(
      src,
      pos,
      blockEnd,
      maxSymbol,
      maxAccuracyLog,
    );
    return { table: parsed.table, nextPos: pos + parsed.bytesRead };
  }
  if (previous === null) {
    throw new ZstdDecodeError(
      "ERR_ZSTD_INVALID_FRAME",
      `${kind} sequence mode=repeat without prior table`,
    );
  }
  return { table: previous, nextPos: pos };
}

class OutputGrowBuffer {
  private buf: Uint8Array;
  private len = 0;
  private readonly maxBytes: number;

  constructor(initialCapacity: number, maxBytes: number) {
    this.maxBytes = maxBytes;
    const cap = Math.max(256, Math.min(initialCapacity, maxBytes));
    this.buf = new Uint8Array(cap);
  }

  get length(): number {
    return this.len;
  }

  ensureExtra(extra: number): void {
    const needed = this.len + extra;
    if (needed > this.maxBytes) {
      throw new ZstdDecodeError(
        "ERR_ZSTD_LIMIT_EXCEEDED",
        `decompressed output exceeds limit (${needed} > ${this.maxBytes})`,
      );
    }
    if (needed <= this.buf.length) return;
    let nextCap = this.buf.length;
    while (nextCap < needed) {
      nextCap = Math.min(this.maxBytes, nextCap * 2);
    }
    const next = new Uint8Array(nextCap);
    next.set(this.buf.subarray(0, this.len), 0);
    this.buf = next;
  }

  appendBytes(bytes: Uint8Array): void {
    if (bytes.length === 0) return;
    this.ensureExtra(bytes.length);
    this.buf.set(bytes, this.len);
    this.len += bytes.length;
  }

  appendRle(byteVal: number, count: number): void {
    if (count === 0) return;
    this.ensureExtra(count);
    this.buf.fill(byteVal, this.len, this.len + count);
    this.len += count;
  }

  appendMatch(offset: number, matchLength: number): void {
    if (offset <= 0 || offset > this.len) {
      throw new ZstdDecodeError(
        "ERR_ZSTD_INVALID_FRAME",
        `invalid match offset ${offset} at output length ${this.len}`,
      );
    }
    this.ensureExtra(matchLength);
    let srcPos = this.len - offset;
    let dstPos = this.len;
    if (offset >= matchLength) {
      this.buf.copyWithin(dstPos, srcPos, srcPos + matchLength);
    } else {
      for (let i = 0; i < matchLength; i += 1) {
        this.buf[dstPos] = this.buf[srcPos]!;
        dstPos += 1;
        srcPos += 1;
      }
    }
    this.len += matchLength;
  }

  finish(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

function decodeCompressedBlock(
  src: Uint8Array,
  blockStart: number,
  blockEnd: number,
  state: BlockState,
  out: OutputGrowBuffer,
): void {
  const { literals, nextPos } = decodeLiteralsSection(
    src,
    blockStart,
    blockEnd,
    state,
  );
  let cursor = nextPos;
  if (cursor >= blockEnd) {
    throw new ZstdDecodeError(
      "ERR_ZSTD_INVALID_FRAME",
      "truncated sequences header",
    );
  }

  const b0 = src[cursor]!;
  cursor += 1;
  let nbSeq: number;
  if (b0 === 0) {
    out.appendBytes(literals);
    return;
  } else if (b0 < 128) {
    nbSeq = b0;
  } else if (b0 < 255) {
    if (cursor >= blockEnd) {
      throw new ZstdDecodeError(
        "ERR_ZSTD_INVALID_FRAME",
        "truncated 2-byte sequence count",
      );
    }
    nbSeq = ((b0 - 128) << 8) + src[cursor]!;
    cursor += 1;
  } else {
    if (cursor + 2 > blockEnd) {
      throw new ZstdDecodeError(
        "ERR_ZSTD_INVALID_FRAME",
        "truncated 3-byte sequence count",
      );
    }
    nbSeq = src[cursor]! + (src[cursor + 1]! << 8) + 0x7f00;
    cursor += 2;
  }

  if (cursor >= blockEnd) {
    throw new ZstdDecodeError(
      "ERR_ZSTD_INVALID_FRAME",
      "missing sequence symbol compression modes byte",
    );
  }
  const modes = src[cursor]!;
  cursor += 1;
  if ((modes & 3) !== 0) {
    throw new ZstdDecodeError(
      "ERR_ZSTD_INVALID_FRAME",
      "non-zero reserved bits in sequence modes byte",
    );
  }
  const llMode = (modes >>> 6) & 3;
  const ofMode = (modes >>> 4) & 3;
  const mlMode = (modes >>> 2) & 3;

  const llRes = resolveSequenceTable(
    src,
    cursor,
    blockEnd,
    llMode,
    PREDEFINED_LL_TABLE,
    state.llTable,
    35,
    9,
    "LL",
  );
  state.llTable = llRes.table;
  const ofRes = resolveSequenceTable(
    src,
    llRes.nextPos,
    blockEnd,
    ofMode,
    PREDEFINED_OF_TABLE,
    state.ofTable,
    31,
    8,
    "OF",
  );
  state.ofTable = ofRes.table;
  const mlRes = resolveSequenceTable(
    src,
    ofRes.nextPos,
    blockEnd,
    mlMode,
    PREDEFINED_ML_TABLE,
    state.mlTable,
    52,
    9,
    "ML",
  );
  state.mlTable = mlRes.table;
  cursor = mlRes.nextPos;

  const reader = new BackwardBitReader(src, cursor, blockEnd);
  let llState = reader.readBits(state.llTable.accuracyLog);
  let ofState = reader.readBits(state.ofTable.accuracyLog);
  let mlState = reader.readBits(state.mlTable.accuracyLog);

  let litPos = 0;
  const blockStartOutLen = out.length;

  for (let i = 0; i < nbSeq; i += 1) {
    const llSym = state.llTable.symbol[llState]!;
    const ofSym = state.ofTable.symbol[ofState]!;
    const mlSym = state.mlTable.symbol[mlState]!;

    if (llSym > 35 || ofSym > 31 || mlSym > 52) {
      throw new ZstdDecodeError(
        "ERR_ZSTD_INVALID_FRAME",
        `invalid sequence symbol (${llSym}, ${ofSym}, ${mlSym})`,
      );
    }

    const ofOffsetBase = ofSym === 0 ? 1 : 2 ** ofSym;
    const offsetRaw = ofOffsetBase + reader.readExtraOffsetBits(ofSym);
    const mlBits = ML_EXTRA_BITS[mlSym]!;
    const matchLength = ML_BASE[mlSym]! + reader.readBits(mlBits);
    const llBits = LL_EXTRA_BITS[llSym]!;
    const literalLength = LL_BASE[llSym]! + reader.readBits(llBits);

    if (i + 1 < nbSeq) {
      const llNb = state.llTable.numBits[llState]!;
      llState = state.llTable.newStateBase[llState]! + reader.readBits(llNb);
      const mlNb = state.mlTable.numBits[mlState]!;
      mlState = state.mlTable.newStateBase[mlState]! + reader.readBits(mlNb);
      const ofNb = state.ofTable.numBits[ofState]!;
      ofState = state.ofTable.newStateBase[ofState]! + reader.readBits(ofNb);
    }

    let offset: number;
    if (offsetRaw > 3) {
      offset = offsetRaw - 3;
      state.rep3 = state.rep2;
      state.rep2 = state.rep1;
      state.rep1 = offset;
    } else {
      const repIndex = literalLength === 0 ? offsetRaw : offsetRaw - 1;
      if (repIndex === 0) {
        offset = state.rep1;
      } else if (repIndex === 1) {
        offset = state.rep2;
        state.rep2 = state.rep1;
        state.rep1 = offset;
      } else if (repIndex === 2) {
        offset = state.rep3;
        state.rep3 = state.rep2;
        state.rep2 = state.rep1;
        state.rep1 = offset;
      } else {
        offset = state.rep1 - 1;
        if (offset <= 0) {
          throw new ZstdDecodeError(
            "ERR_ZSTD_INVALID_FRAME",
            "invalid repeat offset rep1 - 1 <= 0",
          );
        }
        state.rep3 = state.rep2;
        state.rep2 = state.rep1;
        state.rep1 = offset;
      }
    }

    if (litPos + literalLength > literals.length) {
      throw new ZstdDecodeError(
        "ERR_ZSTD_INVALID_FRAME",
        `sequence literalLength ${literalLength} exceeds remaining literals`,
      );
    }
    if (literalLength > 0) {
      out.appendBytes(literals.subarray(litPos, litPos + literalLength));
      litPos += literalLength;
    }
    out.appendMatch(offset, matchLength);
  }

  if (reader.remainingBits !== 0) {
    throw new ZstdDecodeError(
      "ERR_ZSTD_INVALID_FRAME",
      `sequences bitstream trailing bits (${reader.remainingBits})`,
    );
  }

  if (litPos < literals.length) {
    out.appendBytes(literals.subarray(litPos));
  }

  if (out.length - blockStartOutLen > MAX_BLOCK_DECOMPRESSED_BYTES) {
    throw new ZstdDecodeError(
      "ERR_ZSTD_INVALID_FRAME",
      `decompressed block size exceeds ${MAX_BLOCK_DECOMPRESSED_BYTES} bytes`,
    );
  }
}

export class ZstdDecoder {
  static decompress(
    input: Uint8Array,
    maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
  ): Uint8Array {
    if (maxOutputBytes <= 0 || !Number.isFinite(maxOutputBytes)) {
      throw new ZstdDecodeError(
        "ERR_ZSTD_LIMIT_EXCEEDED",
        `invalid maxOutputBytes: ${String(maxOutputBytes)}`,
      );
    }
    if (input.byteLength < 4) {
      throw new ZstdDecodeError(
        "ERR_ZSTD_INVALID_FRAME",
        `input too short (${input.byteLength} bytes)`,
      );
    }

    const out = new OutputGrowBuffer(
      Math.min(Math.max(input.byteLength * 4, 4096), maxOutputBytes),
      maxOutputBytes,
    );

    let pos = 0;
    let decodedFrames = 0;

    while (pos < input.byteLength) {
      if (pos + 4 > input.byteLength) {
        throw new ZstdDecodeError(
          "ERR_ZSTD_INVALID_FRAME",
          `trailing bytes at offset ${pos}`,
        );
      }
      const magic = readU32LE(input, pos);
      pos += 4;

      if (
        magic >= ZSTD_SKIPPABLE_MAGIC_MIN &&
        magic <= ZSTD_SKIPPABLE_MAGIC_MAX
      ) {
        if (pos + 4 > input.byteLength) {
          throw new ZstdDecodeError(
            "ERR_ZSTD_INVALID_FRAME",
            "truncated skippable frame size",
          );
        }
        const skipSize = readU32LE(input, pos);
        pos += 4;
        if (pos + skipSize > input.byteLength) {
          throw new ZstdDecodeError(
            "ERR_ZSTD_INVALID_FRAME",
            "truncated skippable frame payload",
          );
        }
        pos += skipSize;
        decodedFrames += 1;
        continue;
      }

      if (magic !== ZSTD_MAGIC) {
        throw new ZstdDecodeError(
          "ERR_ZSTD_INVALID_FRAME",
          `invalid zstd magic 0x${magic.toString(16)} at offset ${pos - 4}`,
        );
      }

      if (pos >= input.byteLength) {
        throw new ZstdDecodeError(
          "ERR_ZSTD_INVALID_FRAME",
          "truncated frame header descriptor",
        );
      }
      const fhd = input[pos]!;
      pos += 1;
      if ((fhd & 0x08) !== 0) {
        throw new ZstdDecodeError(
          "ERR_ZSTD_INVALID_FRAME",
          "reserved bit set in frame header descriptor",
        );
      }

      const fcsFlag = (fhd >>> 6) & 3;
      const singleSegment = (fhd & 0x20) !== 0;
      const hasChecksum = (fhd & 0x04) !== 0;
      const dictIdBytes = DICT_ID_BYTES[fhd & 3]!;

      let windowSize = 0;
      if (!singleSegment) {
        if (pos >= input.byteLength) {
          throw new ZstdDecodeError(
            "ERR_ZSTD_INVALID_FRAME",
            "truncated window descriptor",
          );
        }
        const wd = input[pos]!;
        pos += 1;
        const exp = wd >>> 3;
        const mant = wd & 7;
        const base = 2 ** (10 + exp);
        windowSize = base + (base / 8) * mant;
        if (windowSize > MAX_WINDOW_BYTES) {
          throw new ZstdDecodeError(
            "ERR_ZSTD_LIMIT_EXCEEDED",
            `window size ${windowSize} exceeds ${MAX_WINDOW_BYTES}`,
          );
        }
      }

      if (dictIdBytes > 0) {
        throw new ZstdDecodeError(
          "ERR_ZSTD_UNSUPPORTED",
          "zstd frames requiring external dictionaries are not supported",
        );
      }

      let frameContentSize: number | null = null;
      const fcsBytes =
        fcsFlag === 0 ? (singleSegment ? 1 : 0) : 1 << fcsFlag;
      if (fcsBytes > 0) {
        if (pos + fcsBytes > input.byteLength) {
          throw new ZstdDecodeError(
            "ERR_ZSTD_INVALID_FRAME",
            "truncated frame content size",
          );
        }
        if (fcsBytes === 1) {
          frameContentSize = input[pos]!;
        } else if (fcsBytes === 2) {
          frameContentSize = (input[pos]! | (input[pos + 1]! << 8)) + 256;
        } else if (fcsBytes === 4) {
          frameContentSize = readU32LE(input, pos);
        } else {
          const lo = readU32LE(input, pos);
          const hi = readU32LE(input, pos + 4);
          frameContentSize = hi * 4294967296 + lo;
        }
        pos += fcsBytes;
        if (frameContentSize > maxOutputBytes) {
          throw new ZstdDecodeError(
            "ERR_ZSTD_LIMIT_EXCEEDED",
            `declared frame content size ${frameContentSize} exceeds ${maxOutputBytes}`,
          );
        }
        out.ensureExtra(frameContentSize);
      }

      const frameStartOut = out.length;
      const blockCap = singleSegment
        ? MAX_BLOCK_DECOMPRESSED_BYTES
        : Math.min(windowSize, MAX_BLOCK_DECOMPRESSED_BYTES);

      const state: BlockState = {
        huffmanTable: null,
        llTable: null,
        ofTable: null,
        mlTable: null,
        rep1: 1,
        rep2: 4,
        rep3: 8,
      };

      let lastBlock = false;
      while (!lastBlock) {
        if (pos + 3 > input.byteLength) {
          throw new ZstdDecodeError(
            "ERR_ZSTD_INVALID_FRAME",
            "truncated block header",
          );
        }
        const blkHdr =
          input[pos]! | (input[pos + 1]! << 8) | (input[pos + 2]! << 16);
        pos += 3;
        lastBlock = (blkHdr & 1) === 1;
        const blockType = (blkHdr >>> 1) & 3;
        const blockSize = blkHdr >>> 3;

        if (blockType === 3) {
          throw new ZstdDecodeError(
            "ERR_ZSTD_INVALID_FRAME",
            "reserved zstd block type 3",
          );
        }

        if (blockType === 0) {
          if (blockSize > blockCap || pos + blockSize > input.byteLength) {
            throw new ZstdDecodeError(
              "ERR_ZSTD_INVALID_FRAME",
              `invalid raw block size ${blockSize}`,
            );
          }
          out.appendBytes(input.subarray(pos, pos + blockSize));
          pos += blockSize;
        } else if (blockType === 1) {
          if (blockSize > blockCap || pos >= input.byteLength) {
            throw new ZstdDecodeError(
              "ERR_ZSTD_INVALID_FRAME",
              `invalid RLE block size ${blockSize}`,
            );
          }
          out.appendRle(input[pos]!, blockSize);
          pos += 1;
        } else {
          if (pos + blockSize > input.byteLength) {
            throw new ZstdDecodeError(
              "ERR_ZSTD_INVALID_FRAME",
              "compressed block exceeds input length",
            );
          }
          decodeCompressedBlock(input, pos, pos + blockSize, state, out);
          pos += blockSize;
        }
      }

      if (
        frameContentSize !== null &&
        out.length - frameStartOut !== frameContentSize
      ) {
        throw new ZstdDecodeError(
          "ERR_ZSTD_INVALID_FRAME",
          `frame output length ${out.length - frameStartOut} !== declared ${frameContentSize}`,
        );
      }

      if (hasChecksum) {
        if (pos + 4 > input.byteLength) {
          throw new ZstdDecodeError(
            "ERR_ZSTD_INVALID_FRAME",
            "truncated content checksum",
          );
        }
        pos += 4;
      }

      decodedFrames += 1;
    }

    if (decodedFrames === 0) {
      throw new ZstdDecodeError(
        "ERR_ZSTD_INVALID_FRAME",
        "no zstd frames found",
      );
    }

    return out.finish();
  }

  static decompressText(
    input: Uint8Array,
    maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
  ): string {
    const raw = ZstdDecoder.decompress(input, maxOutputBytes);
    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
        raw,
      );
    } catch (err) {
      throw new ZstdDecodeError(
        "ERR_ZSTD_INVALID_FRAME",
        "decompressed zstd payload is not valid UTF-8",
        { cause: err },
      );
    }
  }
}
