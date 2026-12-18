/**
 * @file lib/config/toml_import.ts
 * @description Dynamic TOML-loader import for explicit (non-default) paths.
 *
 * Bun caches modules by specifier, so a plain dynamic import serves stale
 * content after a rewrite (probed on 1.4.5). The specifier therefore carries
 * a cache-bust query derived from the file stat (mtime+size by default;
 * callers with their own stat gate may pass their observed mtime). Callers
 * existence-check first if they need their own not-found error shape:
 * loader failures surface as BuildMessage, not SyntaxError.
 */
import { resolve } from "node:path";

export async function importTomlFile(
  path: string,
  bust?: string,
): Promise<unknown> {
  const file = Bun.file(path);
  const version = bust ?? `${file.lastModified}-${file.size}`;
  const specifier = `${resolve(path)}?v=${version}`;
  const mod = (await import(specifier, {
    with: { type: "toml" },
  })) as { default: unknown };
  return mod.default;
}
