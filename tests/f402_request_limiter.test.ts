import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createF402ReplayTransport } from "../lib/f402_replay_transport.ts";
import {
  createRequestLimiter,
  readRequestJournal,
  summarizeRequests,
  type RequestJournalEntry,
} from "../lib/f402_request_limiter.ts";

function responder(statuses: readonly number[], retryAfter?: string) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  let index = 0;
  return {
    calls,
    fetch: async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      const status = statuses[Math.min(index, statuses.length - 1)] ?? 200;
      index += 1;
      return new Response("{}", {
        status,
        headers: retryAfter === undefined ? {} : { "retry-after": retryAfter },
      });
    },
  };
}

const noSleep = async () => {};

describe("createRequestLimiter", () => {
  test("enforces a hard request budget", async () => {
    const target = responder([200]);
    const limiter = createRequestLimiter(target, {
      maxRequests: 2,
      minIntervalMs: 0,
      sleep: noSleep,
    });
    await limiter.fetch("https://x/1", {});
    await limiter.fetch("https://x/2", {});
    await expect(limiter.fetch("https://x/3", {})).rejects.toThrow(
      /F402_REQUEST_BUDGET/,
    );
    expect(target.calls).toHaveLength(2);
    expect(limiter.stats).toEqual({ requests: 2, maxRequests: 2, retries: 0 });
  });

  test("paces requests by the minimum interval", async () => {
    const waits: number[] = [];
    const limiter = createRequestLimiter(responder([200]), {
      maxRequests: 10,
      minIntervalMs: 50,
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    await limiter.fetch("https://x/1", {});
    await limiter.fetch("https://x/2", {});
    // Real clock advanced between the two calls; the second must wait the remainder, not the full gap.
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThan(0);
    expect(waits[0]).toBeLessThanOrEqual(50);
  });

  test("bounds budget and spacing under concurrent callers", async () => {
    const sentAt: number[] = [];
    const limiter = createRequestLimiter(
      {
        fetch: async () => {
          sentAt.push(Date.now());
          return new Response("{}", { status: 200 });
        },
      },
      { maxRequests: 2, minIntervalMs: 25, journalPath: "" },
    );
    const results = await Promise.allSettled(
      Array.from({ length: 4 }, (_unused, index) =>
        limiter.fetch(`https://x/${index}`, {}),
      ),
    );
    // The budget is a ceiling, not a target: 4 concurrent callers must not send a 3rd request.
    expect(sentAt).toHaveLength(2);
    expect(
      results.filter((result) => result.status === "rejected"),
    ).toHaveLength(2);
    expect(limiter.stats).toEqual({ requests: 2, maxRequests: 2, retries: 0 });
    // Concurrent callers must not sleep the same interval in parallel and then fire together.
    expect(sentAt[1]! - sentAt[0]!).toBeGreaterThanOrEqual(20);
  });

  test("retries a 429 using Retry-After, then returns the success", async () => {
    const waits: number[] = [];
    const target = responder([429, 200], "3");
    const limiter = createRequestLimiter(target, {
      maxRequests: 10,
      minIntervalMs: 0,
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    const response = await limiter.fetch("https://x/1", {});
    expect(response.status).toBe(200);
    expect(target.calls).toHaveLength(2);
    expect(waits).toEqual([3000]);
    expect(limiter.stats.retries).toBe(1);
  });

  test("gives up after the retry budget and surfaces the last response", async () => {
    const target = responder([429]);
    const limiter = createRequestLimiter(target, {
      maxRequests: 10,
      minIntervalMs: 0,
      sleep: noSleep,
    });
    const response = await limiter.fetch("https://x/1", {});
    expect(response.status).toBe(429);
    expect(target.calls).toHaveLength(3); // initial + 2 retries
    expect(limiter.stats.retries).toBe(2);
  });

  test("never retries a 401", async () => {
    const target = responder([401]);
    const limiter = createRequestLimiter(target, {
      maxRequests: 10,
      minIntervalMs: 0,
      sleep: noSleep,
    });
    expect((await limiter.fetch("https://x/1", {})).status).toBe(401);
    expect(target.calls).toHaveLength(1);
  });

  test("delegates close", async () => {
    let closed = false;
    const limiter = createRequestLimiter(
      {
        fetch: async () => new Response("{}"),
        close: async () => {
          closed = true;
        },
      },
      { minIntervalMs: 0, sleep: noSleep },
    );
    await limiter.close();
    expect(closed).toBe(true);
  });
});

describe("request journal", () => {
  test("writes one line per run with its counts, even after a budget exhaustion", async () => {
    const lines: string[] = [];
    const limiter = createRequestLimiter(responder([200]), {
      maxRequests: 1,
      minIntervalMs: 0,
      label: "test:run",
      sleep: noSleep,
      appendJournal: async (_path, line) => {
        lines.push(line);
      },
    });
    await limiter.fetch("https://x/1", {});
    await limiter.fetch("https://x/2", {}).catch(() => {});
    await limiter.close();
    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0]!) as RequestJournalEntry;
    expect(entry.kind).toBe("f402-requests");
    expect(entry.label).toBe("test:run");
    expect(entry.requests).toBe(1);
    expect(entry.maxRequests).toBe(1);
    expect(entry.exhausted).toBe(true);
    expect(entry.finishedAtMs).toBeGreaterThanOrEqual(entry.startedAtMs);
  });

  test("close is idempotent", async () => {
    const lines: string[] = [];
    const limiter = createRequestLimiter(responder([200]), {
      minIntervalMs: 0,
      sleep: noSleep,
      appendJournal: async (_path, line) => {
        lines.push(line);
      },
    });
    await limiter.fetch("https://x/1", {});
    await limiter.close();
    await limiter.close();
    expect(lines).toHaveLength(1);
  });

  test("a run that carried no request writes nothing", async () => {
    const lines: string[] = [];
    const limiter = createRequestLimiter(responder([200]), {
      minIntervalMs: 0,
      sleep: noSleep,
      appendJournal: async (_path, line) => {
        lines.push(line);
      },
    });
    await limiter.close();
    expect(lines).toEqual([]);
  });

  test("summarizes a window by label", () => {
    const now = Date.parse("2026-11-28T22:00:00Z");
    const entry = (
      label: string,
      finishedAtMs: number,
      requests: number,
      extra: Partial<RequestJournalEntry> = {},
    ): RequestJournalEntry => ({
      kind: "f402-requests",
      runId: `${label}-${finishedAtMs}`,
      label,
      startedAtMs: finishedAtMs - 1000,
      finishedAtMs,
      requests,
      retries: 0,
      maxRequests: 200,
      exhausted: false,
      ...extra,
    });
    const entries = [
      entry("performance:player", now - 5 * 60_000, 8),
      entry("performance:player", now - 20 * 60_000, 2, { retries: 1 }),
      entry("probe:rro", now - 10 * 60_000, 4, { exhausted: true }),
      entry("performance:player", now - 90 * 60_000, 100), // outside a 40 min window
    ];
    const summary = summarizeRequests(entries, now - 40 * 60_000);
    expect(summary.runs).toBe(3);
    expect(summary.requests).toBe(14);
    expect(summary.retries).toBe(1);
    expect(summary.exhaustedRuns).toBe(1);
    expect(summary.byLabel[0]).toEqual({
      label: "performance:player",
      runs: 2,
      requests: 10,
    });
    expect(summary.byLabel[1]).toEqual({
      label: "probe:rro",
      runs: 1,
      requests: 4,
    });
    expect(summary.firstAtMs).toBe(now - 20 * 60_000 - 1000);
    expect(summary.lastAtMs).toBe(now - 5 * 60_000);
  });
});

describe("transport wiring", () => {
  const tempDir = (): string => mkdtempSync(join(tmpdir(), "f402-limit-"));

  test("a configured transport journals its requests under its label", async () => {
    const dir = tempDir();
    try {
      const journalPath = join(dir, "requests.jsonl");
      const transport = await createF402ReplayTransport({
        fetchImpl: async () => new Response("{}", { status: 200 }),
        requestLimit: { minIntervalMs: 0, journalPath },
        label: "test:transport",
      });
      await transport.fetch("https://fantasy402.com/cloud/api/X", {});
      await transport.fetch("https://fantasy402.com/cloud/api/Y", {});
      await transport.close();
      const entries = readFileSync(journalPath, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as RequestJournalEntry);
      expect(entries).toHaveLength(1);
      expect(entries[0]?.label).toBe("test:transport");
      expect(entries[0]?.requests).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a test seam without requestLimit stays unjournaled and unpaced", async () => {
    const dir = tempDir();
    try {
      const journalPath = join(dir, "requests.jsonl");
      const transport = await createF402ReplayTransport({
        fetchImpl: async () => new Response("{}", { status: 200 }),
        label: "test:seam",
      });
      await transport.fetch("https://fantasy402.com/cloud/api/X", {});
      await transport.close();
      expect(Bun.file(journalPath).size).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("readRequestJournal", () => {
  test("missing file is empty, foreign and torn lines are counted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "f402-journal-"));
    try {
      expect(await readRequestJournal(join(dir, "nope.jsonl"))).toEqual({
        entries: [],
        unreadable: 0,
      });

      const path = join(dir, "mixed.jsonl");
      writeFileSync(
        path,
        [
          JSON.stringify({
            kind: "f402-requests",
            runId: "a",
            label: "x",
            startedAtMs: 1,
            finishedAtMs: 2,
            requests: 1,
            retries: 0,
            maxRequests: 200,
            exhausted: false,
          }),
          '{"kind":"something-else"}',
          "{not json",
        ].join("\n"),
      );
      const read = await readRequestJournal(path);
      expect(read.entries).toHaveLength(1);
      expect(read.entries[0]?.label).toBe("x");
      expect(read.unreadable).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("requests report CLI", () => {
  const root = join(import.meta.dir, "..");
  const run = (args: readonly string[]) =>
    Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "scripts/f402_requests_report.ts",
        ...args,
      ],
      {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, F402_REQUEST_JOURNAL: "" },
      },
    );

  test("--help exits 0 and lists examples", () => {
    const proc = run(["--help"]);
    expect(proc.exitCode).toBe(0);
    expect(proc.stdout.toString("utf8")).toContain("Examples:");
  });

  test("an unknown flag exits 2 with the usage text", () => {
    const proc = run(["--bogus"]);
    expect(proc.exitCode).toBe(2);
    expect(proc.stderr.toString("utf8")).toContain('unknown flag "--bogus"');
  });

  test("a non-positive window exits 2 with an example", () => {
    const proc = run(["--since-min", "0"]);
    expect(proc.exitCode).toBe(2);
    expect(proc.stderr.toString("utf8")).toContain("--since-min 40");
  });

  test("an empty journal reports zero runs and says why", () => {
    const dir = mkdtempSync(join(tmpdir(), "f402-report-"));
    try {
      const proc = run(["--journal", join(dir, "empty.jsonl")]);
      expect(proc.exitCode).toBe(0);
      const out = proc.stdout.toString("utf8");
      expect(out).toContain("0 request(s) across 0 run(s)");
      expect(out).toContain("no runs recorded in this window");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
