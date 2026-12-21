/**
 * @file src/odds/image-artifact-meta.ts
 * @description Validated, sealed raster artifact for odds pages.
 *
 * Only the 1.4.5 native surface is used: `Bun.Image.metadata()` resolves `{ width, height, format }`
 * and `Bun.CryptoHasher` provides the digest. A custom ambient `Bun.Image` declaration is
 * deliberately absent: `bun-types@1.4.5` already declares the pipeline, and a global `namespace Bun`
 * augments an import alias rather than merging.
 */

import { imageErrorCode } from "../../lib/image_errors.ts";
import {
  MAX_IMAGE_EDGE,
  MAX_UNTRUSTED_IMAGE_PIXELS,
} from "../../lib/image_limits.ts";
import { sha256HexBytes } from "../../lib/sha256_hex.ts";

export type AllowedImageFormat = "png" | "jpeg" | "webp";

const ALLOWED_IMAGE_FORMATS: ReadonlySet<string> = new Set<AllowedImageFormat>([
  "png",
  "jpeg",
  "webp",
]);

/** Largest encoded artifact read into memory by `probeBytes`. */
export const MAX_PROBE_BYTE_LENGTH = 16 * 1024 * 1024;
/** Longest edge accepted by `Bun.Image.resize()` and by this probe. */
export const MAX_IMAGE_DIMENSION_PX = MAX_IMAGE_EDGE;
/** Local alias for the shared untrusted-upload ceiling. */
export const MAX_IMAGE_TOTAL_PIXELS = MAX_UNTRUSTED_IMAGE_PIXELS;

function isAllowedImageFormat(format: string): format is AllowedImageFormat {
  return ALLOWED_IMAGE_FORMATS.has(format);
}

export interface ImageArtifactSummary {
  readonly format: AllowedImageFormat;
  readonly width: number;
  readonly height: number;
  readonly byteLength: number;
  readonly sha256Hex: string;
}

export class ImageArtifactMeta {
  readonly #sealedBytes: Uint8Array;
  readonly format: AllowedImageFormat;
  readonly width: number;
  readonly height: number;
  readonly sha256Hex: string;

  private constructor(
    sealedBytes: Uint8Array,
    format: AllowedImageFormat,
    width: number,
    height: number,
    sha256Hex: string,
  ) {
    this.#sealedBytes = sealedBytes;
    this.format = format;
    this.width = width;
    this.height = height;
    this.sha256Hex = sha256Hex;
    Object.freeze(this);
  }

  /**
   * Copy, validate and summarize encoded bytes. The copy is private to the artifact: callers that
   * need the validated bytes for R2 or a downstream encoder use `toBytes()`.
   */
  static async probeBytes(
    sourceBytes: ArrayBufferView | ArrayBuffer,
    maxByteLength: number = MAX_PROBE_BYTE_LENGTH,
  ): Promise<ImageArtifactMeta> {
    if (!Number.isSafeInteger(maxByteLength) || maxByteLength <= 0) {
      throw new RangeError(
        `ERR_IMAGE_BOUNDS: maxByteLength must be a positive safe integer, got ${String(maxByteLength)}`,
      );
    }

    const sourceView = ArrayBuffer.isView(sourceBytes)
      ? new Uint8Array(
          sourceBytes.buffer,
          sourceBytes.byteOffset,
          sourceBytes.byteLength,
        )
      : new Uint8Array(sourceBytes);

    if (sourceView.byteLength === 0 || sourceView.byteLength > maxByteLength) {
      throw new RangeError(
        `ERR_IMAGE_BOUNDS: Byte length ${sourceView.byteLength} outside (0, ${maxByteLength}]`,
      );
    }

    const sealedBytes = new Uint8Array(sourceView.byteLength);
    sealedBytes.set(sourceView);

    let nativeMetadata: Bun.Image.Metadata;
    try {
      const processor = new Bun.Image(sealedBytes, {
        maxPixels: MAX_IMAGE_TOTAL_PIXELS,
      });
      nativeMetadata = await processor.metadata();
    } catch (error) {
      if (imageErrorCode(error) === "ERR_IMAGE_TOO_MANY_PIXELS") {
        throw new RangeError(
          `ERR_IMAGE_DIMENSIONS_INVALID: exceeds ${MAX_IMAGE_TOTAL_PIXELS} pixels`,
        );
      }
      throw error;
    }

    const format = String(nativeMetadata.format).toLowerCase();
    if (!isAllowedImageFormat(format)) {
      throw new TypeError(
        `ERR_IMAGE_FORMAT_UNSUPPORTED: ${format || "unknown"}`,
      );
    }

    const { width, height } = nativeMetadata;
    if (
      typeof width !== "number" ||
      typeof height !== "number" ||
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      width <= 0 ||
      height <= 0 ||
      width > MAX_IMAGE_DIMENSION_PX ||
      height > MAX_IMAGE_DIMENSION_PX ||
      width * height > MAX_IMAGE_TOTAL_PIXELS
    ) {
      throw new RangeError(
        `ERR_IMAGE_DIMENSIONS_INVALID: ${String(width)}x${String(height)}`,
      );
    }

    const sha256Hex = sha256HexBytes(sealedBytes);

    return new ImageArtifactMeta(sealedBytes, format, width, height, sha256Hex);
  }

  get byteLength(): number {
    return this.#sealedBytes.byteLength;
  }

  /** Defensive copy; mutating it can never change the sealed artifact. */
  toBytes(): Uint8Array {
    return this.#sealedBytes.slice();
  }

  toSummary(): ImageArtifactSummary {
    return Object.freeze({
      format: this.format,
      width: this.width,
      height: this.height,
      byteLength: this.byteLength,
      sha256Hex: this.sha256Hex,
    });
  }

  toJSON(): ImageArtifactSummary {
    return this.toSummary();
  }

  [Bun.inspect.custom](): string {
    return (
      `ImageArtifactMeta(${this.format} ${this.width}x${this.height} ` +
      `bytes=${this.byteLength} sha256=${this.sha256Hex.slice(0, 12)})`
    );
  }
}
