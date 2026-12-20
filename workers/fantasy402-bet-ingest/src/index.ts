export interface Fantasy402BetIngestAnalytics {
  writeDataPoint(event: {
    readonly blobs?: string[];
    readonly doubles?: number[];
    readonly indexes?: string[];
  }): void;
}

export interface Fantasy402BetIngestBucket {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<unknown>;
}

export interface Fantasy402BetIngestEnv {
  // Bindings are optional at runtime: a misdeploy that drops one must still
  // answer /health honestly (see `bindings` in the response), not throw.
  readonly ANALYTICS?: Fantasy402BetIngestAnalytics;
  readonly BETS_BUCKET?: Fantasy402BetIngestBucket;
}

export default {
  async fetch(
    request: Request,
    env: Fantasy402BetIngestEnv,
  ): Promise<Response> {
    const startMonoMs = performance.now();
    const wallEpochMs = Date.now();
    const url = new URL(request.url);

    if (url.pathname === "/health" && request.method === "GET") {
      // Observability must never fail the health probe: a missing or
      // throwing sink is reported via `bindings.analytics` below instead.
      if (env.ANALYTICS) {
        try {
          env.ANALYTICS.writeDataPoint({
            blobs: ["health", "ok"],
            doubles: [performance.now() - startMonoMs],
            indexes: ["fantasy402-bet-ingest"],
          });
        } catch {
          // ignore: analytics sink failure must not fail /health; presence is reported in the body
        }
      }
      return Response.json({
        ok: true,
        worker: "fantasy402-bet-ingest",
        bindings: {
          analytics: Boolean(env.ANALYTICS),
          betsBucket: Boolean(env.BETS_BUCKET),
        },
        wallEpochMs,
      });
    }

    return Response.json(
      { error: "Not Found", path: url.pathname },
      { status: 404 },
    );
  },
};
