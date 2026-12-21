#!/usr/bin/env bun
/**
 * @file bin/image-meta.ts
 * @description Native `Bun.file().image()` & `Bun.Image` metadata, SHA-256, and LQIP inspector.
 *
 * Default bare invocation (`image-meta <file>`) prints `{ width, height, format }` for strict
 * CLI compatibility. Pass `--full` (or `--lqip`) for byte size, SHA-256, MIME type, and inline
 * blur placeholder, and `--yaml` to emit `Bun.YAML.stringify` output. `--strict` validates
 * png/jpeg/webp through `ImageArtifactMeta` before printing.
 */

import { YAML } from "bun";
import { contentTypeFor } from "../lib/logo_image.ts";
import { sha256HexBytes } from "../lib/sha256_hex.ts";
import { ImageArtifactMeta } from "../src/odds/image-artifact-meta.ts";

Bun.Image.backend = "bun";

const rawArgs = process.argv.slice(2);
let full = false;
let lqipOnly = false;
let asYaml = false;
let strict = false;
let file: string | undefined;

for (const arg of rawArgs) {
  if (arg === "--help" || arg === "-h") {
    console.log(
      "Usage: image-meta [--full] [--lqip] [--yaml] [--strict] <file|- for stdin>",
    );
    process.exit(0);
  } else if (arg === "--full") {
    full = true;
  } else if (arg === "--lqip") {
    lqipOnly = true;
  } else if (arg === "--yaml") {
    asYaml = true;
  } else if (arg === "--strict") {
    strict = true;
  } else if (!arg.startsWith("-") || arg === "-") {
    file = arg;
  }
}

if (!file) {
  console.error(
    "Usage: image-meta [--full] [--lqip] [--yaml] [--strict] <file|- for stdin>",
  );
  process.exit(1);
}

try {
  const readBytes = async (): Promise<Uint8Array> =>
    file === "-"
      ? new Uint8Array(
          await Bun.readableStreamToArrayBuffer(Bun.stdin.stream()),
        )
      : new Uint8Array(await Bun.file(file).arrayBuffer());

  if (!full && !lqipOnly) {
    let meta: { width: number; height: number; format: string };
    if (strict) {
      const artifact = await ImageArtifactMeta.probeBytes(await readBytes());
      meta = {
        width: artifact.width,
        height: artifact.height,
        format: artifact.format,
      };
    } else {
      const image = file === "-" ? Bun.stdin.image() : Bun.file(file).image();
      meta = await image.metadata();
    }
    console.log(
      asYaml
        ? YAML.stringify(meta, null, 2).trimEnd()
        : JSON.stringify(meta, null, 2),
    );
  } else {
    const bytes = await readBytes();
    const artifact = strict ? await ImageArtifactMeta.probeBytes(bytes) : null;
    const image = new Bun.Image(bytes);
    const meta =
      artifact === null
        ? await image.metadata()
        : {
            width: artifact.width,
            height: artifact.height,
            format: artifact.format,
          };
    if (lqipOnly && !full) {
      console.log(await image.placeholder());
    } else {
      const placeholder = await image.placeholder();
      const sha256 = artifact?.sha256Hex ?? sha256HexBytes(bytes);
      const payload = {
        file: file === "-" ? "<stdin>" : file,
        width: meta.width,
        height: meta.height,
        format: meta.format,
        contentType: contentTypeFor(meta.format),
        bytes: artifact?.byteLength ?? bytes.byteLength,
        sha256,
        placeholder,
      };
      console.log(
        asYaml
          ? YAML.stringify(payload, null, 2).trimEnd()
          : JSON.stringify(payload, null, 2),
      );
    }
  }
} catch (error) {
  const code =
    error instanceof Error && "code" in error ? String(error.code) : "";
  const message = error instanceof Error ? error.message : String(error);
  const prefix = code === "" || message.startsWith(code) ? "" : `${code}: `;
  console.error(`image-meta: ${prefix}${message}`);
  process.exit(1);
}
