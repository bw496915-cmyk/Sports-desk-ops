/**
 * @file types/assets.d.ts
 * @description Ambient module declarations for Bun native HTML & CSS bundler imports.
 */

declare module "*.html" {
  import type { HTMLBundle } from "bun";
  const bundle: HTMLBundle;
  export default bundle;
}

declare module "*.css" {
  const href: string;
  export default href;
}

/**
 * Bun's file loader returns a path string for any unrecognised asset.
 *
 * `bun run` resolves to the file's absolute path on disk (Bun verifies it exists); `bun build`
 * copies the file into `outdir` per `naming.asset` and rewrites the import to a path relative to
 * the output, optionally prefixed by `publicPath`. Both are a string.
 */
declare module "*.svg" {
  const path: string;
  export default path;
}

/**
 * `?raw` import suffix: decoded file text (works in `bun run` and `bun test`; `bun build` on
 * Bun 1.4.5 rejects query-string imports). On 1.4.5, `?raw` matches the exact suffix only
 * (`?raw=1` falls back), preserves CRLF, strips a UTF-8 BOM, decodes a UTF-16LE BOM as UTF-16LE,
 * and reads a UTF-16BE BOM as raw Latin-1 bytes — do not use it for binary files or byte-exact
 * digests unless a test checks raw on-disk bytes.
 */
declare module "*.yaml?raw" {
  const content: string;
  export default content;
}
