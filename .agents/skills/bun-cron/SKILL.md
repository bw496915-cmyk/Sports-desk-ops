---
name: bun-cron
description: >-
  Author, configure, verify, and debug native Bun cron workflows in this repo using lib/bun_cron.ts.
  Covers the scheduler vs. supervisor boundary, repo port/plist/dry-run footguns, and Bun 1.4+
  timezone/OS-registration invariants.
---

# Native Bun Cron (Repo Contract)

Fleet scripts must use [`lib/bun_cron.ts`](../../../lib/bun_cron.ts) rather than calling raw `Bun.cron` directly:
`startInProcessCron`, `wireInProcessCronLifecycle`, `parseCronSchedule` / `parseCronScheduleOrNull`, `previewCronSchedule`, `installOsCronJob`, `removeOsCronJob`, `isBunOsCronInvocation`, and `osCronWorkerPath`.

Full integration guide and scheduling tiers: [`docs/runbooks/os_bun_cron_integration_guide.md`](../../../docs/runbooks/os_bun_cron_integration_guide.md). Live API reference: `bun run bun:docs-mcp search "Bun.cron"`.

## Scheduler vs. Supervisor Boundary

`Bun.cron` is a **scheduler**, not a process supervisor. OS-level `Bun.cron(path, schedule, title)` spawns a subprocess per tick that exits as soon as `scheduled()` resolves. Use:

- **Long-running daemons / HTTP servers (`:4020`):** `launchd` (`KeepAlive=true`) or `systemd.service`.
- **Periodic isolated jobs:** OS-level `installOsCronJob` (3-arg `await Bun.cron(path, schedule, title)` — note the Bun globals docs sometimes omit the `schedule` arg).
- **In-process sweeps inside a daemon:** `startInProcessCron` (`using job = ...` or `wireInProcessCronLifecycle`).

## Repo-Specific Footguns

1. **Port mismatch (`:4020` vs `:3000`):** `resolveSportsdeskDaemonPort` (`lib/bun_serve_port.ts`) defaults to `4020`, whereas bare `services/sportsdesk_webview_server.ts` falls back to `:3000` when `PORT` is unset. Always pass explicit `PORT=4020`.
2. **Plist regeneration wipes hand-edits:** Re-registering `bun.cron.<title>.plist` overwrites the file in place (dropping custom `EnvironmentVariables`). Read config from a committed file in `lib/health_watcher.ts` or use a custom non-`bun.cron` launchd agent.
3. **`--dry-run` still writes state:** `workers/health_watcher.ts --once --dry-run` suppresses Telegram delivery but still updates `scratch/health-watcher-state.json`. Test with an isolated path:
   ```sh
   HEALTH_WATCHER_STATE_PATH=/tmp/hw-test.json bun run workers/health_watcher.ts --once --dry-run
   ```

## Bun 1.4+ Invariants

- **Local-time default:** `Bun.cron.parse` and in-process `Bun.cron` evaluate in host local time unless `{ tz }` is passed.
- **No `{ tz }` on OS registration:** `installOsCronJob` refuses `{ tz }` because `launchd`/`crontab` run in host local time.
- **Zero-overlap & survival:** Next tick is computed only after the handler settles. An uncaught throw exits the tick process (`1`) without cancelling future ticks.
- **macOS logs:** Hardcoded to `/tmp/bun.cron.<title>.{stdout,stderr}.log` (wiped on reboot); write durable audit logs under `~/Library/Logs/<app>/`. Windows Task Scheduler caps tasks at 48 triggers.
