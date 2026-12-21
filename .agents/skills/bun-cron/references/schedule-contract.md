# Schedule and runtime verification

## Timezone and DST

Bun documents timezone overrides for `Bun.cron.parse` and the in-process callback, not OS-level registration. See [Bun Cron: Time zone](https://bun.com/docs/runtime/cron#time-zone) and its platform sections. Verify the exact Bun revision and native scheduler before applying platform-specific semantics.

Example read-only control: parse `0 8 * * *` in `America/Chicago` using reference instants at 00:00 UTC on January 12 and July 12, 2026. Bun 1.4.5 returns 14:00 UTC in January and 13:00 UTC in July. Add a case for a nonexistent or repeated wall time if the configured hour falls in a transition. This proves Bun's calculation, not a launchd/crontab receipt.

## In-process timer

Exercise a short handler alongside one that exceeds its interval and one that throws. Check actual overlap/skipped-run behavior and error policy for the pinned runtime. Dispose or stop timers in tests, and do not infer OS scheduling or process recovery from an in-process result.

## OS job

- Inspect the actual installed scheduler config and its loaded status, without printing credentials. Verify absolute executable and working directory, args, timezone policy, state paths, output paths, and last successful run. On macOS inspect the plist fields rather than guessing a log directory.
- Render locally and check configuration without loading. A reused Bun job title can replace a generated definition; do not hand-edit fields you need to survive regeneration.
- Run one isolated worker check with explicitly disposable state/output and network disabled or stubbed as appropriate. A dry-run label may suppress a notification but still write local state.
- After an authorized change, verify the next scheduled instant and independently check a recent invocation and its intended output. A periodic job is not a supervisor for an HTTP service.
