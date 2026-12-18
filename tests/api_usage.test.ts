import { beforeEach, describe, expect, test } from "bun:test";
import {
  apiUsageKey,
  beginApiCall,
  classifyRouteSpecificity,
  decodeBunRouteParam,
  endApiCall,
  extractApiRequestMeta,
  getApiUsageSnapshot,
  matchBunRoute,
  resetApiUsage,
  resolveBunDispatch,
  sortBunRoutesBySpecificity,
  subscribeApiUsage,
  trackedFetch,
} from "../packages/ui/src/api_usage.ts";

describe("api_usage · key normalization", () => {
  test("drops query strings and collapses ids/logins", () => {
    expect(
      apiUsageKey("/api/incident/demo-1/bundle.tar.zst?revision=x", "POST"),
    ).toBe("POST /api/incident/:id/bundle.tar.zst");
    expect(apiUsageKey("/heatmap/demo-1.png")).toBe("GET /heatmap/:id.png");
    expect(apiUsageKey("/api/incident/normalize/feed", "POST")).toBe(
      "POST /api/incident/normalize/feed",
    );
    expect(apiUsageKey("/api/kpis?window=24", "GET")).toBe("GET /api/kpis");
    expect(apiUsageKey("http://127.0.0.1:4022/api/agent/GP301")).toBe(
      "GET /api/agent/:id",
    );
    expect(
      apiUsageKey(
        "/api/alerts/3f2b8c1e-9d4a-4e6b-8f7a-0c1d2e3f4a5b/ack",
        "post",
      ),
    ).toBe("POST /api/alerts/:id/ack");
    expect(apiUsageKey("/api/live-wagers/769158444", "GET")).toBe(
      "GET /api/live-wagers/:id",
    );
    expect(apiUsageKey("/", "GET")).toBe("GET /");
  });

  test("reads the method from a Request when init is absent", () => {
    const request = new Request("http://localhost/api/kpis", {
      method: "POST",
    });
    expect(apiUsageKey(request)).toBe("POST /api/kpis");
  });
});

describe("api_usage · session meter", () => {
  beforeEach(() => resetApiUsage());

  test("records outcomes, pending calls and average latency", () => {
    const a = beginApiCall("GET /api/kpis");
    const b = beginApiCall("GET /api/kpis");
    expect(getApiUsageSnapshot().pending).toBe(2);
    endApiCall(a, 200);
    endApiCall(b, 503);
    const snapshot = getApiUsageSnapshot();
    expect(snapshot.calls).toBe(2);
    expect(snapshot.ok).toBe(1);
    expect(snapshot.failed).toBe(1);
    expect(snapshot.pending).toBe(0);
    expect(snapshot.rows[0]?.key).toBe("GET /api/kpis");
    expect(snapshot.rows[0]?.avgMs).not.toBeNull();
  });

  test("returns a stable snapshot between records", () => {
    endApiCall(beginApiCall("GET /api/kpis"), 200);
    const first = getApiUsageSnapshot();
    expect(getApiUsageSnapshot()).toBe(first);
    endApiCall(beginApiCall("GET /api/kpis"), 200);
    expect(getApiUsageSnapshot()).not.toBe(first);
  });

  test("notifies subscribers and reset clears rows", () => {
    let notifications = 0;
    const unsubscribe = subscribeApiUsage(() => {
      notifications += 1;
    });
    endApiCall(beginApiCall("GET /api/kpis"), 200);
    expect(notifications).toBe(2); // begin + end
    expect(getApiUsageSnapshot().rows).toHaveLength(1);
    resetApiUsage();
    expect(getApiUsageSnapshot().rows).toHaveLength(0);
    expect(notifications).toBe(3);
    unsubscribe();
  });
});

describe("api_usage · trackedFetch", () => {
  const originalFetch = globalThis.fetch;
  beforeEach(() => resetApiUsage());

  test("records a successful response without altering it", async () => {
    globalThis.fetch = (async () =>
      new Response("ok", { status: 200 })) as unknown as typeof fetch;
    try {
      const response = await trackedFetch("/api/kpis?window=24");
      expect(response.status).toBe(200);
      const snapshot = getApiUsageSnapshot();
      expect(snapshot.rows[0]?.key).toBe("GET /api/kpis");
      expect(snapshot.rows[0]?.ok).toBe(1);
      expect(snapshot.rows[0]?.lastStatus).toBe(200);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("coalesces concurrent identical plain GETs into one network call", async () => {
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      await Bun.sleep(25);
      return new Response("shared-body", { status: 200 });
    }) as unknown as typeof fetch;
    try {
      const [a, b] = await Promise.all([
        trackedFetch("/api/kpis?window=24"),
        trackedFetch("/api/kpis?window=24"),
      ]);
      expect(fetchCalls).toBe(1);
      expect(await a.text()).toBe("shared-body");
      expect(await b.text()).toBe("shared-body");
      const snapshot = getApiUsageSnapshot();
      expect(snapshot.calls).toBe(2);
      expect(snapshot.coalesced).toBe(1);
      expect(snapshot.rows[0]?.key).toBe("GET /api/kpis");
      expect(snapshot.rows[0]?.coalesced).toBe(1);
      expect(snapshot.rows[0]?.pending).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("does not coalesce different queries or a non-GET", async () => {
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      await Bun.sleep(10);
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;
    try {
      await Promise.all([
        trackedFetch("/api/kpis?window=1"),
        trackedFetch("/api/kpis?window=2"),
        trackedFetch("/api/kpis", { method: "POST" }),
      ]);
      expect(fetchCalls).toBe(3);
      expect(getApiUsageSnapshot().coalesced).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("does not coalesce a GET that carries caller options", async () => {
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      await Bun.sleep(10);
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;
    try {
      await Promise.all([
        trackedFetch("/api/kpis", { headers: { "x-test": "1" } }),
        trackedFetch("/api/kpis", { headers: { "x-test": "1" } }),
      ]);
      expect(fetchCalls).toBe(2);
      expect(getApiUsageSnapshot().coalesced).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a sequential GET after settle is a new network call", async () => {
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;
    try {
      await trackedFetch("/api/kpis");
      await trackedFetch("/api/kpis");
      expect(fetchCalls).toBe(2);
      expect(getApiUsageSnapshot().coalesced).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("records a transport failure and rethrows", async () => {
    globalThis.fetch = (async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;
    try {
      await expect(trackedFetch("/api/live-wagers")).rejects.toThrow(
        "network down",
      );
      const snapshot = getApiUsageSnapshot();
      expect(snapshot.rows[0]?.key).toBe("GET /api/live-wagers");
      expect(snapshot.rows[0]?.failed).toBe(1);
      expect(snapshot.rows[0]?.lastStatus).toBeNull();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("api_usage · Bun.serve route specificity & params", () => {
  beforeEach(() => resetApiUsage());

  test("orders routes most-specific-first matching Bun.serve({ routes })", () => {
    const unordered = [
      "/*",
      "/api/*",
      "/api/users/:id",
      "/api/users/me",
    ];
    expect(sortBunRoutesBySpecificity(unordered)).toEqual([
      "/api/users/me",
      "/api/users/:id",
      "/api/*",
      "/*",
    ]);
    expect(classifyRouteSpecificity("/api/users/me")).toBe("static");
    expect(classifyRouteSpecificity("/api/users/:id")).toBe("param");
    expect(classifyRouteSpecificity("/api/*")).toBe("wildcard");
    expect(classifyRouteSpecificity("/*")).toBe("catch-all");

    expect(matchBunRoute("/api/users/me", unordered)).toEqual({
      pattern: "/api/users/me",
      specificity: "static",
      params: {},
    });
    expect(matchBunRoute("/api/users/42", unordered)).toEqual({
      pattern: "/api/users/:id",
      specificity: "param",
      params: { id: "42" },
    });
    expect(matchBunRoute("/api/other/thing", unordered)).toEqual({
      pattern: "/api/*",
      specificity: "wildcard",
      params: {},
    });
    expect(matchBunRoute("/about", unordered)).toEqual({
      pattern: "/*",
      specificity: "catch-all",
      params: {},
    });
  });

  test("extracts method, path, route params, and query keys without storing values", () => {
    const meta = extractApiRequestMeta(
      "/api/dns/benchmark?host=fantasy402.com&window=24",
      "get",
    );
    expect(meta).toEqual({
      key: "GET /api/dns/benchmark",
      method: "GET",
      path: "/api/dns/benchmark",
      routeParams: [],
      queryParamNames: ["host", "window"],
      specificity: "static",
    });

    const paramMeta = extractApiRequestMeta(
      "/api/agent/GP301?depth=2&includeRates=true",
    );
    expect(paramMeta).toEqual({
      key: "GET /api/agent/:id",
      method: "GET",
      path: "/api/agent/:id",
      routeParams: [":id"],
      queryParamNames: ["depth", "includeRates"],
      specificity: "param",
    });
  });

  test("trackedFetch records split method/path/params without leaking query values", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response("ok", { status: 200 })) as unknown as typeof fetch;
    try {
      await trackedFetch("/api/bet-ticker?window=24&agent=SECRET1");
      const row = getApiUsageSnapshot().rows[0];
      expect(row?.method).toBe("GET");
      expect(row?.path).toBe("/api/bet-ticker");
      expect(row?.queryParamNames).toEqual(["agent", "window"]);
      expect(JSON.stringify(row)).not.toContain("SECRET1");
      expect(JSON.stringify(row)).not.toContain("window=24");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("resolveBunDispatch returns fetch fallback when no declared route matches", () => {
    const routes = ["/theme.json", "/api/users/:id"];
    expect(resolveBunDispatch("/api/users/99", routes)).toEqual({
      kind: "route",
      pattern: "/api/users/:id",
      specificity: "param",
      params: { id: "99" },
    });
    expect(resolveBunDispatch("/avatars/avatar.png", routes)).toEqual({
      kind: "fetch",
      pattern: null,
      specificity: "fetch",
      params: {},
    });
  });

  test("decodeBunRouteParam decodes once without throwing on literal % or invalid UTF-8", () => {
    expect(decodeBunRouteParam("50%25")).toBe("50%");
    expect(decodeBunRouteParam("100%")).toBe("100%");
    expect(decodeBunRouteParam("caf%C3%A9")).toBe("café");
    expect(decodeBunRouteParam("%FF")).toBe("\uFFFD");
    expect(decodeBunRouteParam("a%2Fb")).toBe("a/b");
    expect(decodeBunRouteParam("a%252Fb")).toBe("a%2Fb");
    expect(matchBunRoute("/api/users/50%25", ["/api/users/:id"])).toEqual({
      pattern: "/api/users/:id",
      specificity: "param",
      params: { id: "50%" },
    });
    expect(matchBunRoute("/api/users/100%", ["/api/users/:id"])).toEqual({
      pattern: "/api/users/:id",
      specificity: "param",
      params: { id: "100%" },
    });
  });
});
