/**
 * workerd has no global `Bun`. The tool layer is pure data + schemas, but
 * `lib/sportsdesk_mcp_server.ts` evaluates one `Bun.fileURLToPath()` at module
 * load and `lib/nsh_frame_codec.ts` allocates frames with `Bun.allocUnsafe()`.
 * Both are shimmed here. Environment-dependent defaults are never reached
 * because the Worker injects `policyEnv` and `resolveAuthToken` explicitly.
 *
 * This module must be imported before the server module.
 */

interface BunCompat {
  readonly env: Record<string, string | undefined>;
  fileURLToPath(url: string | URL): string;
  allocUnsafe(size: number): Uint8Array;
}

const scope = globalThis as unknown as { Bun?: unknown };

if (scope.Bun === undefined) {
  scope.Bun = {
    env: {},
    fileURLToPath: (url) =>
      decodeURIComponent(
        url instanceof URL ? url.pathname : new URL(url).pathname,
      ),
    allocUnsafe: (size) => new Uint8Array(size),
  } satisfies BunCompat;
}

export {};
