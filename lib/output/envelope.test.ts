import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readEnvelope, wrapEnvelope } from "./envelope.ts";

const SOURCE_REF = {
  kind: "local_exempt",
  path: join(tmpdir(), "corpus.jsonl"),
  reason: "test fixture",
} as const;

describe("wrapEnvelope", () => {
  test("wraps data with a complete v2 meta and ok status", () => {
    const env = wrapEnvelope(
      { players: 3 },
      {
        runId: "run-1",
        generatedAt: "2026-12-17T00:00:00.000Z",
        dataWindowMaxAt: "2026-12-15",
        sourceRef: SOURCE_REF,
        inputStamp: "123:456:abcdef0123456789",
      },
    );
    expect(env.meta).toEqual({
      schemaVersion: 2,
      runId: "run-1",
      generatedAt: "2026-12-17T00:00:00.000Z",
      dataWindowMaxAt: "2026-12-15",
      sourceKind: "local_exempt",
      sourceRef: SOURCE_REF,
      inputStamp: "123:456:abcdef0123456789",
      dataStatus: "ok",
      degradedReasons: [],
    });
    expect(env.data).toEqual({ players: 3 });
  });

  test("degradedReasons flip the status to degraded", () => {
    const env = wrapEnvelope(
      { players: 0 },
      {
        runId: "run-2",
        sourceRef: SOURCE_REF,
        degradedReasons: ["no in-window players ranked"],
      },
    );
    expect(env.meta.dataStatus).toBe("degraded");
    expect(env.meta.generatedAt).toBeString();
  });
});

describe("readEnvelope (v1/v2 shim)", () => {
  test("unwraps v2 payloads with meta", () => {
    const env = wrapEnvelope({ a: 1 }, { runId: "r", sourceRef: SOURCE_REF });
    const read = readEnvelope<{ a: number }>(env);
    expect(read.version).toBe(2);
    expect(read.data).toEqual({ a: 1 });
    expect(read.meta?.runId).toBe("r");
  });

  test("reads legacy flat v1 payloads untouched", () => {
    const flat = { generatedAt: "2026-12-01T00:00:00.000Z", totalPlayers: 7 };
    const read = readEnvelope<typeof flat>(flat);
    expect(read.version).toBe(1);
    expect(read.meta).toBeNull();
    expect(read.data).toBe(flat);
  });

  test("malformed meta falls back to v1 instead of throwing", () => {
    const weird = { meta: { schemaVersion: 2 }, data: { x: 1 } };
    const read = readEnvelope<typeof weird>(weird);
    expect(read.version).toBe(1);
    expect(read.data).toBe(weird);
  });
});
