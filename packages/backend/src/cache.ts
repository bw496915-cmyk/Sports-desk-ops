/**
 * @file packages/backend/src/cache.ts
 * @description Content-stamped bounded caches and JSON readers for the SportsDesk dashboard backend.
 */

const CONTENT_STAMP_CHUNK_BYTES = 256 * 1024;

/**
 * Return a sha256 content stamp for a file, or `null` if unavailable.
 * Unlike an mtime+size stamp, a same-size rewrite with a preserved mtime
 * still invalidates — the stamp changes whenever the bytes do. Hashing is
 * chunked so large files are never held whole in memory; the cost is one
 * sequential read per check (backend files here are a few MB at most).
 */
export async function contentStamp(filePath: string): Promise<string | null> {
  const file = Bun.file(filePath);
  const st = await file.stat().catch(() => null);
  if (st === null) return null;
  const hasher = new Bun.CryptoHasher("sha256");
  for (let offset = 0; offset < st.size; offset += CONTENT_STAMP_CHUNK_BYTES) {
    hasher.update(
      await file
        .slice(offset, Math.min(st.size, offset + CONTENT_STAMP_CHUNK_BYTES))
        .bytes(),
    );
  }
  return hasher.digest("hex");
}

/** Bounded key-value cache keyed by an opaque file stamp string. */
export class BoundedStampCache<T> {
  private readonly store = new Map<
    string,
    { readonly stamp: string; readonly value: T }
  >();
  private readonly maxEntries: number;

  constructor(maxEntries = 24) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  get size(): number {
    return this.store.size;
  }

  getIfFresh(key: string, stamp: string): T | undefined {
    const hit = this.store.get(key);
    if (hit !== undefined && hit.stamp === stamp) {
      return hit.value;
    }
    return undefined;
  }

  set(key: string, stamp: string, value: T): void {
    if (this.store.size >= this.maxEntries && !this.store.has(key)) {
      this.store.clear();
    }
    this.store.set(key, { stamp, value });
  }

  delete(key: string): void {
    this.store.delete(key);
  }

  clear(): void {
    this.store.clear();
  }
}

export interface CachedJsonReader {
  readCachedJson: <T>(
    filePath: string,
  ) => Promise<{ stamp: string; value: T } | null>;
  clear: () => void;
}

/** Create a content-stamped JSON file reader bounded to `maxEntries` paths. */
export function createCachedJsonReader(maxEntries = 24): CachedJsonReader {
  const cache = new BoundedStampCache<unknown>(maxEntries);
  return {
    async readCachedJson<T>(
      filePath: string,
    ): Promise<{ stamp: string; value: T } | null> {
      const stamp = await contentStamp(filePath);
      if (stamp === null) {
        cache.delete(filePath);
        return null;
      }
      const hit = cache.getIfFresh(filePath, stamp);
      if (hit !== undefined) {
        return { stamp, value: hit as T };
      }
      const value = (await Bun.file(filePath).json()) as T;
      cache.set(filePath, stamp, value);
      return { stamp, value };
    },
    clear() {
      cache.clear();
    },
  };
}
