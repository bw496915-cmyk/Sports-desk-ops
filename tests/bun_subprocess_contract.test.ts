/**
 * @file tests/bun_subprocess_contract.test.ts
 * @description Re-measures the Bun.Subprocess members listed on the reference page.
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";

// @bun-behavior: bun-subprocess

const MEMBERS = [
  "disconnect",
  "exitCode",
  "exited",
  "kill",
  "killed",
  "pid",
  "readable",
  "ref",
  "resourceUsage",
  "send",
  "signalCode",
  "stderr",
  "stdin",
  "stdio",
  "stdout",
  "terminal",
  "unref",
] as const;

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 1000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const ptyAvailable = (() => {
  try {
    const proc = Bun.spawn(["true"], {
      terminal: { cols: 80, rows: 24, data() {} },
    });
    proc.terminal?.close();
    proc.kill();
    return true;
  } catch {
    // The DSH sandbox refuses PTY allocation; keep the non-PTY members covered.
    return false;
  }
})();

describe("Bun.Subprocess members", () => {
  test("the prototype has the listed members plus connected and writable", () => {
    const proc = Bun.spawn(["true"], { stdout: "ignore", stderr: "ignore" });
    const proto: object = Object.getPrototypeOf(proc);
    expect(Object.getOwnPropertyNames(proto)).toEqual([
      "connected",
      ...MEMBERS.slice(0, 6),
      "readable",
      "ref",
      "resourceUsage",
      "send",
      "signalCode",
      "stderr",
      "stdin",
      "stdio",
      "stdout",
      "terminal",
      "unref",
      "writable",
    ]);
    expect(typeof Reflect.get(proto, Symbol.asyncDispose)).toBe("function");
    expect(Reflect.get(proc, Symbol.toStringTag)).toBe("Subprocess");
    proc.kill();
  });

  test("killed stays false until the process is reaped, then is true for every exit", async () => {
    const running = Bun.spawn(["sleep", "30"], {
      stdout: "ignore",
      stderr: "ignore",
    });
    expect(running.pid).toBeGreaterThan(0);
    expect(running.exitCode).toBeNull();
    expect(running.signalCode).toBeNull();
    expect(running.killed).toBe(false);
    expect(running.exited).toBeInstanceOf(Promise);
    expect(running.kill()).toBeUndefined();
    expect(running.killed).toBe(false);
    expect(await running.exited).toBe(143);
    expect(running.killed).toBe(true);
    expect(running.exitCode).toBeNull();
    expect(running.signalCode).toBe("SIGTERM");

    const clean = Bun.spawn(["true"], { stdout: "ignore", stderr: "ignore" });
    expect(await clean.exited).toBe(0);
    expect(clean.killed).toBe(true);
    expect(clean.exitCode).toBe(0);
    expect(clean.signalCode).toBeNull();

    const killed = Bun.spawn(["sleep", "30"], {
      stdout: "ignore",
      stderr: "ignore",
    });
    killed.kill("SIGKILL");
    expect(await killed.exited).toBe(137);
    expect(killed.exitCode).toBeNull();
    expect(killed.signalCode).toBe("SIGKILL");
  });

  test("streams, stdio, and resourceUsage follow the spawn options", async () => {
    const defaults = Bun.spawn([process.execPath, "--version"]);
    expect(defaults.stdin).toBeUndefined();
    expect(defaults.stderr).toBeUndefined();
    expect(defaults.stdout).toBeInstanceOf(ReadableStream);
    expect(defaults.readable).toBe(defaults.stdout);
    expect(defaults.terminal).toBeUndefined();
    expect(defaults.stdio).toEqual([null, null, null]);
    expect(defaults.resourceUsage()).toBeUndefined();
    await defaults.exited;

    const piped = Bun.spawn(["sleep", "30"], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    });
    expect(piped.stdin?.constructor.name).toBe("FileSink");
    expect(Reflect.get(piped, "writable")).toBe(piped.stdin);
    expect(piped.stdout).toBeInstanceOf(ReadableStream);
    expect(piped.stderr).toBeInstanceOf(ReadableStream);
    const extra = piped.stdio[3];
    if (typeof extra !== "number") {
      throw new Error(`stdio[3] was ${typeof extra}`);
    }
    expect(piped.stdio[0]).toBeNull();
    expect(piped.stdio[1]).toBeNull();
    expect(piped.stdio[2]).toBeNull();
    expect(piped.stdio[3]).toBe(extra);
    piped.kill();
    await piped.exited;
    const usage = piped.resourceUsage();
    if (usage === undefined) {
      throw new Error("resourceUsage() returned undefined after exit");
    }
    expect(typeof usage.cpuTime.user).toBe("bigint");
    expect(typeof usage.cpuTime.system).toBe("bigint");
    expect(typeof usage.cpuTime.total).toBe("bigint");
    expect(usage.cpuTime.total).toBe(usage.cpuTime.user + usage.cpuTime.system);
    expect(typeof usage.maxRSS).toBe("number");
  });

  test("IPC send returns true, and disconnect closes the channel", async () => {
    const plain = Bun.spawn([process.execPath, "--version"], {
      stdout: "ignore",
      stderr: "ignore",
    });
    expect(() => plain.send("hi")).toThrow(
      "Subprocess.send() can only be used if an IPC channel is open.",
    );
    expect(plain.disconnect()).toBeUndefined();
    plain.kill();
    await plain.exited;

    let received: unknown;
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        'process.send({ from: "child" }); setInterval(() => {}, 1000);',
      ],
      {
        stdout: "ignore",
        stderr: "ignore",
        ipc(message) {
          received = message;
        },
      },
    );
    expect(Reflect.get(child, "connected")).toBe(true);
    const sent: unknown = child.send({ hi: "parent" });
    expect(sent).toBe(true);
    const deadline = Date.now() + 1000;
    while (received === undefined && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(received).toEqual({ from: "child" });
    child.disconnect();
    expect(Reflect.get(child, "connected")).toBe(false);
    expect(() => child.send("again")).toThrow(
      "Subprocess.send() can only be used if an IPC channel is open.",
    );
    child.kill();
    await child.exited;
  });

  test("asyncDispose, ref, and unref", async () => {
    const disposed = Bun.spawn(["sleep", "30"], {
      stdout: "ignore",
      stderr: "ignore",
    });
    const started = Date.now();
    await disposed[Symbol.asyncDispose]();
    expect(Date.now() - started).toBeLessThan(1000);
    expect(disposed.killed).toBe(true);
    expect(disposed.signalCode).toBe("SIGTERM");

    const unrefStarted = Date.now();
    const unrefed = Bun.spawn(
      [
        process.execPath,
        "-e",
        'Bun.spawn(["sleep","30"],{stdout:"ignore",stderr:"ignore"}).unref()',
      ],
      { stdout: "ignore", stderr: "pipe" },
    );
    expect(await unrefed.exited).toBe(0);
    expect(Date.now() - unrefStarted).toBeLessThan(2000);

    const refStarted = Date.now();
    const refed = Bun.spawn(
      [
        process.execPath,
        "-e",
        'const p = Bun.spawn(["sleep","0.2"],{stdout:"ignore",stderr:"ignore"}); p.unref(); p.ref()',
      ],
      { stdout: "ignore", stderr: "pipe" },
    );
    expect(await refed.exited).toBe(0);
    expect(Date.now() - refStarted).toBeGreaterThanOrEqual(150);
  });

  test("spawnSync resourceUsage is an object, and terminal is rejected", () => {
    const sync = Bun.spawnSync([process.execPath, "-e", "process.exit(0)"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(sync.success).toBe(true);
    expect(sync.exitCode).toBe(0);
    expect(sync.signalCode ?? null).toBeNull();
    expect(typeof sync.resourceUsage).toBe("object");
    expect(typeof sync.resourceUsage.cpuTime.total).toBe("bigint");
    expect(() =>
      Reflect.apply(Bun.spawnSync, Bun, [
        ["true"],
        { terminal: { data() {} } },
      ]),
    ).toThrow(
      "terminal option is only supported for Bun.spawn, not Bun.spawnSync",
    );
  });

  test("macOS ignores a cgroup path", async () => {
    if (process.platform !== "darwin") return;
    const proc = Bun.spawn([process.execPath, "--version"], {
      stdout: "ignore",
      stderr: "ignore",
      cgroup: "/no/such/cgroup",
    });
    expect(await proc.exited).toBe(0);
  });

  test("ArrayBufferView stdout and stderr throw before spawning", () => {
    expect(() => Bun.spawn(["true"], { stdout: new Uint8Array(16) })).toThrow(
      "ArrayBufferView cannot be used for stdout/stderr yet",
    );
    expect(() => Bun.spawn(["true"], { stderr: new Uint8Array(16) })).toThrow(
      "ArrayBufferView cannot be used for stdout/stderr yet",
    );
  });

  test("a pre-aborted signal throws AbortError synchronously with cause", () => {
    const controller = new AbortController();
    const reason = new Error("cancelled");
    controller.abort(reason);
    let caught: unknown;
    try {
      Bun.spawn(["true"], { signal: controller.signal });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    const aborted = caught as Error & { cause?: unknown };
    expect(aborted.name).toBe("AbortError");
    expect(aborted.message).toBe("The operation was aborted");
    expect(aborted.cause).toBe(reason);
  });

  test("aborting after spawn surfaces through exited, not a spawn throw", async () => {
    const controller = new AbortController();
    const proc = Bun.spawn(["sleep", "5"], {
      signal: controller.signal,
      stdout: "ignore",
      stderr: "ignore",
    });
    controller.abort();
    expect(await proc.exited).toBe(143);
    expect(proc.signalCode).toBe("SIGTERM");
  });

  test("env is the launch snapshot; explicit env and spawnSyncBounded see mutations", () => {
    const name = `BUN_SPAWN_ENV_PROBE_${process.pid}`;
    process.env[name] = "late";
    const script = `process.stdout.write(process.env.${name} ?? "unset")`;
    try {
      const omitted = Bun.spawnSync([process.execPath, "-e", script], {
        stdout: "pipe",
      });
      const explicit = Bun.spawnSync([process.execPath, "-e", script], {
        stdout: "pipe",
        env: process.env,
      });
      const bounded = spawnSyncBounded([process.execPath, "-e", script]);
      expect(omitted.stdout.toString()).toBe("unset");
      expect(explicit.stdout.toString()).toBe("late");
      expect(bounded.stdout.toString()).toBe("late");
    } finally {
      delete process.env[name];
    }
  });

  test("maxBuffer overflow kills with SIGTERM instead of truncating", async () => {
    const proc = Bun.spawn(
      [process.execPath, "-e", 'process.stdout.write("x".repeat(200000))'],
      { stdout: "pipe", stderr: "ignore", maxBuffer: 1000 },
    );
    expect(await proc.exited).toBe(143);
    expect(proc.signalCode).toBe("SIGTERM");
    expect(proc.exitCode).toBeNull();
    expect(proc.killed).toBe(true);
  });

  test("spawnSync accepts but never delivers onExit and onDisconnect", () => {
    let exited = 0;
    let disconnected = 0;
    const result = Bun.spawnSync(["true"], {
      onExit: () => {
        exited += 1;
      },
      onDisconnect: () => {
        disconnected += 1;
      },
    } as never);
    expect(result.exitCode).toBe(0);
    expect(exited).toBe(0);
    expect(disconnected).toBe(0);
  });

  test("argv0 overrides the child's argv[0]", () => {
    const result = Bun.spawnSync(
      [process.execPath, "-e", "process.stdout.write(process.argv0)"],
      { argv0: "fake-bun", stdout: "pipe" },
    );
    expect(result.stdout.toString()).toBe("fake-bun");
  });

  test("Bun.file works as stdin and stdout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bun-spawn-io-"));
    const input = join(dir, "in.txt");
    const output = join(dir, "out.txt");
    writeFileSync(input, "file-in");
    await Bun.write(output, "");
    const proc = Bun.spawn(
      [process.execPath, "-e", "process.stdin.pipe(process.stdout)"],
      { stdin: Bun.file(input), stdout: Bun.file(output) },
    );
    expect(await proc.exited).toBe(0);
    expect(await Bun.file(output).text()).toBe("file-in");
  });

  test("onExit receives the subprocess first; ipc receives the message first", async () => {
    let exitArgs: unknown[] = [];
    const proc = Bun.spawn(["true"], {
      onExit: (...args: unknown[]) => {
        exitArgs = args;
      },
      stdout: "ignore",
      stderr: "ignore",
    });
    await proc.exited;
    await waitFor(() => exitArgs.length > 0);
    expect(exitArgs[0]).toBe(proc);
    expect(exitArgs[1]).toBe(0);
    expect(exitArgs[2]).toBeNull();
    expect(exitArgs).toHaveLength(4);

    let ipcArgs: unknown[] = [];
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        "process.send?.('m'); setTimeout(() => process.exit(0), 20)",
      ],
      {
        serialization: "json",
        ipc: (...args: unknown[]) => {
          ipcArgs = args;
        },
        stdout: "ignore",
        stderr: "ignore",
      },
    );
    await child.exited;
    await waitFor(() => ipcArgs.length > 0);
    expect(ipcArgs[0]).toBe("m");
    expect(ipcArgs[1]).toBe(child);
    expect(ipcArgs).toHaveLength(3);
  });

  test.skipIf(!Bun.which("node"))(
    "serialization json interoperates with a node child both ways",
    async () => {
      let received: unknown;
      const child = Bun.spawn(
        [
          "node",
          "-e",
          "process.on('message', m => process.send?.({ echo: m })); setTimeout(() => process.exit(0), 300)",
        ],
        {
          serialization: "json",
          ipc: (message) => {
            received = message;
          },
          stdout: "ignore",
          stderr: "ignore",
        },
      );
      child.send({ a: 1, nested: [true, null] });
      await waitFor(() => received !== undefined);
      await child.exited;
      expect(received).toEqual({ echo: { a: 1, nested: [true, null] } });
    },
  );

  test.skipIf(!ptyAvailable)(
    "a terminal spawn routes all streams to the PTY",
    async () => {
      const chunks: Uint8Array[] = [];
      const terminal = Bun.spawn(
        [process.execPath, "-e", "console.log(process.stdout.isTTY)"],
        {
          terminal: {
            cols: 80,
            rows: 24,
            data(_term, data) {
              chunks.push(data);
            },
          },
        },
      );
      expect(terminal.terminal).toBeInstanceOf(Bun.Terminal);
      expect(terminal.stdin).toBeNull();
      expect(terminal.stdout).toBeNull();
      expect(terminal.stderr).toBeNull();
      expect(terminal.readable).toBeNull();
      await terminal.exited;
      terminal.terminal?.close();
      expect(Buffer.concat(chunks).toString()).toContain("true");
    },
  );
});
