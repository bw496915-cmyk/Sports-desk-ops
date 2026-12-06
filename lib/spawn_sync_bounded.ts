/**
 * @file lib/spawn_sync_bounded.ts
 * @description Drop-in `Bun.spawnSync` wrapper with guardrail defaults.
 *
 * A blocking spawn buffers every byte of output in memory, and without a timeout it
 * can hang the caller forever. `Bun.spawnSync` supports `timeout` and `maxBuffer`,
 * but few call sites set either, so the defaults live here: 10 min and 16 MiB, with
 * SIGKILL on expiry. These are guardrails, not budgets — a known-slow command
 * (full CI, network upload) should pass a larger `timeout`/`maxBuffer` explicitly.
 *
 * Typed as `typeof Bun.spawnSync` so callers keep the overloads and the
 * `stdout: "pipe"` -> `Buffer` narrowing.
 *
 * Environment: when the caller does not pass `env`, the helper forwards the **current**
 * `process.env` (Bun's own default is the launch-time snapshot). A runtime PATH change is
 * therefore visible to the child, and so is any secret added to `process.env` after launch;
 * pass an explicit `env` to prune it.
 */

export const SPAWN_SYNC_TIMEOUT_MS = 600_000;
export const SPAWN_SYNC_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

type SyncOptions = Bun.SpawnOptions.SpawnSyncOptions<"ignore", "pipe", "pipe">;

interface SyncCommandOptions extends SyncOptions {
  cmd: string[];
}

export const spawnSyncBounded: typeof Bun.spawnSync = ((
  cmdOrOptions: string[] | SyncCommandOptions,
  options: SyncOptions = {},
) => {
  const isCommand = Array.isArray(cmdOrOptions);
  const command = isCommand ? cmdOrOptions : cmdOrOptions.cmd;
  const base = (isCommand ? options : cmdOrOptions) as SyncOptions & {
    cmd?: string[];
  };
  const { cmd: _ignored, ...rest } = base;
  void _ignored;

  return Bun.spawnSync(command, {
    ...rest,
    // Bun defaults `env` to the parent's launch-time snapshot, so a runtime PATH or
    // other env mutation is invisible unless passed explicitly. Callers that need a
    // pruned environment still win: only the default changes.
    env: rest.env ?? process.env,
    timeout: rest.timeout ?? SPAWN_SYNC_TIMEOUT_MS,
    maxBuffer: rest.maxBuffer ?? SPAWN_SYNC_MAX_OUTPUT_BYTES,
    killSignal: rest.killSignal ?? "SIGKILL",
  });
}) as typeof Bun.spawnSync;
