---
name: bun-cron
description: Diagnose or implement SportsDesk schedules with Bun.cron. Use for next-run arithmetic, in-process timers, or OS job configuration; distinguish scheduler behavior from worker behavior.
---

# Choose the scheduler before testing

- **Next occurrence only:** `Bun.cron.parse` is a read-only calculation. Use an explicit reference instant and IANA timezone, and report the resulting UTC instant and intended wall time.
- **While a daemon is alive:** use the in-process callback form. Verify handler duration, failures, and teardown on the pinned Bun; do not claim an in-memory timer survives process exit.
- **Runs while the shell is closed:** identify the actual OS scheduler. The Bun OS registration overload has no timezone option. Check that the scheduler itself implements the desired clock; setting the child process's `TZ` does not establish what time the scheduler fires. Do not use one fixed UTC offset for a DST-observing zone.

Read the checkout pin and [the verification and OS checklist](references/schedule-contract.md) for the selected mode. Check winter/summer and transition boundaries for calendar schedules. Use local test fixtures for worker behavior; a worker's `--dry-run` can still write state.

Registration, replacement and removal change machine state. Do not execute them while diagnosing or without authorization for that host/job. A config file, loaded job, completed invocation and successful publish are separate evidence.
