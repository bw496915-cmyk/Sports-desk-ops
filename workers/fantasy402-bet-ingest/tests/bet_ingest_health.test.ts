/**
 * /health failure-isolation contract: observability must never fail the
 * health probe. The handler reports binding presence via `bindings.*`, so a
 * missing or throwing ANALYTICS sink must still answer 200 with
 * `analytics: false` instead of throwing on the datapoint write.
 */
import { describe, expect, test } from "bun:test";

import worker, {
  type Fantasy402BetIngestBucket,
  type Fantasy402BetIngestEnv,
} from "../src/index.ts";

const bucket: Fantasy402BetIngestBucket = {
  get: async () => null,
  put: async () => undefined,
};

async function health(env: unknown): Promise<Response> {
  return worker.fetch(
    new Request("http://ingest.test/health"),
    env as Fantasy402BetIngestEnv,
  );
}

describe("fantasy402-bet-ingest /health", () => {
  test("answers 200 with analytics:false when the ANALYTICS binding is absent", async () => {
    const res = await health({ BETS_BUCKET: bucket });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      bindings: { analytics: boolean; betsBucket: boolean };
    };
    expect(body.ok).toBe(true);
    expect(body.bindings).toEqual({ analytics: false, betsBucket: true });
  });

  test("answers 200 when the ANALYTICS sink throws", async () => {
    const res = await health({
      ANALYTICS: {
        writeDataPoint: () => {
          throw new Error("analytics backend down");
        },
      },
      BETS_BUCKET: bucket,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean };
    expect(body.ok).toBe(true);
  });

  test("writes the datapoint when the sink is healthy", async () => {
    const points: unknown[] = [];
    const res = await health({
      ANALYTICS: {
        writeDataPoint: (point: unknown) => {
          points.push(point);
        },
      },
      BETS_BUCKET: bucket,
    });
    expect(res.status).toBe(200);
    expect(points).toHaveLength(1);
    expect(points[0]).toMatchObject({ blobs: ["health", "ok"] });
  });
});
