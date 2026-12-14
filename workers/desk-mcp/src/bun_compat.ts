/**
 * workerd has no global `Bun`. The shared modules use the inspection symbol
 * and file paths at startup, SHA-256 for bearer verification and byte buffers
 * for NSH frames. The Worker injects policyEnv and resolveAuthToken.
 *
 * This module must be imported before the server module.
 */

import { createHash } from "node:crypto";
import { inspect } from "node:util";

interface BunCompat {
  readonly env: Record<string, string | undefined>;
  readonly inspect: typeof inspect;
  readonly CryptoHasher: {
    hash(algorithm: "sha256", input: string): Uint8Array;
  };
  fileURLToPath(url: string | URL): string;
  allocUnsafe(size: number): Uint8Array;
}

if (Reflect.get(globalThis, "Bun") === undefined) {
  Reflect.set(globalThis, "Bun", {
    env: {},
    inspect,
    CryptoHasher: {
      hash: (algorithm, input) => createHash(algorithm).update(input).digest(),
    },
    fileURLToPath: (url) =>
      decodeURIComponent(
        url instanceof URL ? url.pathname : new URL(url).pathname,
      ),
    allocUnsafe: (size) => new Uint8Array(size),
  } satisfies BunCompat);
}
