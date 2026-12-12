import { expect, test } from "bun:test";
import { webcrypto } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCollectorAccess } from "../lib/collector_access.ts";
import { readCollectorStatus } from "../scripts/serve_collector_access.ts";
import { updateGsliveCollectorPassword } from "../lib/gslive_collector_password.ts";

function setup(staging = false) {
  let now = Date.now();
  const writes: string[] = [];
  const hostname = "keys.example.invalid";
  const serve = createCollectorAccess({
    hostname,
    staging,
    now: () => now,
    verify: async (token) => token === "owner" || token === "other-session",
    status: async () => ({
      gslive: { state: "unknown", checkedAt: null, feeds: "pending" },
      f402: { state: "unknown", checkedAt: null },
    }),
    assets: { "/": "synthetic" },
    update: async (name, value) => {
      if (value !== "fake-value") throw new Error("bad input");
      writes.push(name);
      return "saved";
    },
  });
  const request = (
    route: string,
    data?: object,
    headers: Record<string, string> = {},
  ) =>
    serve(
      new Request("https://" + hostname + route, {
        method: data ? "POST" : "GET",
        headers: {
          host: hostname,
          "cf-access-jwt-assertion": "owner",
          "x-collector-action": "change",
          origin: "https://" + hostname,
          "sec-fetch-site": "same-origin",
          "content-type": "application/json",
          ...headers,
        },
        ...(data ? { body: JSON.stringify(data) } : {}),
      }),
    );
  return {
    writes,
    request,
    tick(ms: number) {
      now += ms;
    },
  };
}
test("owner and origin checks precede the update path and staging always denies writes", async () => {
  const { request, writes } = setup();
  for (const route of ["/", "/app.js", "/api/status"]) {
    expect(
      (
        await request(route, undefined, {
          "cf-access-jwt-assertion": "service",
        })
      ).status,
    ).toBe(403);
    expect(
      (await request(route, undefined, { host: "elsewhere.invalid" })).status,
    ).toBe(403);
  }
  for (const name of [
    "sec-fetch-site",
    "content-type",
    "origin",
    "x-collector-action",
  ]) {
    expect(
      (
        await request(
          "/api/challenge",
          { collector: "f402" },
          { [name]: "other" },
        )
      ).status,
    ).toBe(403);
  }
  expect((await request("/api/challenge", { collector: "other" })).status).toBe(
    400,
  );
  expect((await request("/api/update", { password: "fake" })).status).toBe(400);
  expect((await request("/api/status")).headers.get("cache-control")).toContain(
    "no-store",
  );
  expect(writes).toEqual([]);
  const stage = setup(true);
  expect(
    (await stage.request("/api/challenge", { collector: "f402" })).status,
  ).toBe(403);
  expect((await stage.request("/api/update", {})).status).toBe(403);
  expect(stage.writes).toEqual([]);
});

test("encrypted update is bound to collector, signed session and single-use nonce", async () => {
  const { request, tick, writes } = setup();
  const collector = "gslive";
  async function prepare(inner: string) {
    const r = await request("/api/challenge", { collector });
    expect(r.status).toBe(200);
    const { nonce, publicKey } = (await r.json()) as {
      nonce: string;
      publicKey: webcrypto.JsonWebKey;
    };
    expect(publicKey.d).toBeUndefined();
    const key = await webcrypto.subtle.importKey(
      "jwk",
      publicKey,
      { name: "RSA-OAEP", hash: "SHA-256" },
      false,
      ["encrypt"],
    );
    const plain = new TextEncoder().encode(
      JSON.stringify({ nonce, collector: inner, password: "fake-value" }),
    );
    const cipher = await webcrypto.subtle.encrypt(
      { name: "RSA-OAEP" },
      key,
      plain,
    );
    return { nonce, ciphertext: Buffer.from(cipher).toString("base64") };
  }
  const input = await prepare(collector);
  expect(
    (
      await request("/api/update", input, {
        "cf-access-jwt-assertion": "other-session",
      })
    ).status,
  ).toBe(409);
  expect(await (await request("/api/update", input)).json()).toEqual({
    ok: true,
  });
  expect((await request("/api/update", input)).status).toBe(409);
  expect((await request("/api/challenge", { collector })).status).toBe(429);
  tick(3500);
  expect((await request("/api/update", await prepare("f402"))).status).toBe(
    400,
  );
  tick(3500);
  const expired = await prepare(collector);
  tick(61000);
  expect((await request("/api/update", expired)).status).toBe(409);
  expect(writes).toEqual(["gslive"]);
}, 30000);

test("GSLive password persists last and only after a successful live report", async () => {
  let fail = true;
  const entries = new Map([["GSLIVE_USERNAME", "fake-user"]]);
  const request = Object.assign(
    async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (String(url).includes("signin"))
        return Response.json({
          GSID: "fixture",
          ganchrowSessionId: "fixture-gate",
        });
      if (String(init?.body).includes("getBetLog"))
        return Response.json({ e: 0 });
      return fail
        ? Response.json({ e: 1, d: "denied" }, { status: 401 })
        : Response.json({ e: 0, r: { bets: [] } });
    },
    { preconnect: fetch.preconnect },
  );
  const store = {
    request,
    read: async (name: string) => entries.get(name) ?? null,
    save: async (name: string, value: string) => {
      entries.set(name, value);
    },
  };
  expect(await updateGsliveCollectorPassword("fake-value", store)).toBe(
    "rejected",
  );
  expect(entries.size).toBe(1);
  fail = false;
  expect(await updateGsliveCollectorPassword("fake-value", store)).toBe(
    "saved",
  );
  expect(Array.from(entries.keys()).at(-1)).toBe("GSLIVE_PASSWORD");
  expect(entries.size).toBe(4);
});

test("status only projects current permitted receipt fields", async () => {
  const base = await mkdtemp(join(tmpdir(), "collector-status-"));
  try {
    const g = join(base, "g"),
      f = join(base, "f");
    await writeFile(
      g,
      JSON.stringify({
        schemaVersion: 1,
        checkedAt: new Date().toISOString(),
        status: "login_required",
        feeds: "failed",
        details: "private",
      }),
    );
    await writeFile(
      f,
      JSON.stringify({
        kind: "f402-session-refresh",
        observedAtMs: Date.now(),
        reason: "fresh",
        ok: true,
        extra: "private",
      }),
    );
    const report = await readCollectorStatus(g, f);
    expect(report.gslive.state).toBe("login_required");
    expect(report.f402.state).toBe("active");
    expect(JSON.stringify(report)).not.toContain("private");
    await writeFile(
      g,
      JSON.stringify({
        schemaVersion: 1,
        checkedAt: new Date(0).toISOString(),
        status: "active",
        feeds: "verified",
      }),
    );
    expect((await readCollectorStatus(g, f)).gslive.state).toBe("unknown");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
