import { expect, test } from "bun:test";
import {
  refreshDirectoryReports,
  refreshPendingReport,
} from "../scripts/publish_report_feeds.ts";
import type { R2S3Client } from "../lib/r2_s3_client.ts";
import { sha256Hex } from "../lib/shared_primitives.ts";

const tree = "agent-tree/latest.json";
const index = "agent-index/latest.json";
const pending = "f402-pending/latest.json";
const scope = { agentID: "OWNER", agentType: "M" };
const generatedAt = "2026-01-01T00:00:00.000Z";
function createStore() {
  const objects: Record<string, string> = {
    [pending]: JSON.stringify({
      schemaVersion: 1,
      kind: "f402-pending",
      generatedAt,
    }),
    [tree]: JSON.stringify({
      schemaVersion: 1,
      roots: ["ROOT"],
      nodes: {},
      generatedAt,
    }),
    [index]: JSON.stringify({ schemaVersion: 1, agents: {}, generatedAt }),
  };
  const writes: string[] = [];
  const store: Pick<R2S3Client, "bucket" | "getObject" | "writeWithMetadata"> =
    {
      bucket: "sportsdesk-ops-reports",
      getObject: async (key) => {
        const value = objects[key];
        if (!value) return { status: 404, body: null, etag: null };
        return {
          status: 200,
          etag: '"' + sha256Hex(new TextEncoder().encode(value)) + '"',
          body: new TextEncoder().encode(value),
        };
      },
      writeWithMetadata: async (key, bytes, opts) => {
        expect(opts?.ifMatch).toBe(
          '"' + sha256Hex(new TextEncoder().encode(objects[key]!)) + '"',
        );
        expect(opts?.cacheControl).toBe("no-store");
        expect(opts?.retry).toBe(0);
        expect(opts?.metadata?.["write-id"]).toBeTruthy();
        const payload =
          typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
        expect(opts?.metadata?.sha256).toBe(sha256Hex(payload));
        writes.push(key);
        objects[key] = new TextDecoder().decode(payload);
        return payload.byteLength;
      },
    };
  return { store, writes, objects };
}
const hierarchy = async (_url: string, init: RequestInit) => {
  const params = new URLSearchParams(String(init.body));
  expect(params.get("agentID")).toBe(scope.agentID);
  expect(params.get("agentOwner")).toBe(scope.agentID);
  return Response.json({
    PLAYERS: [],
    EXTRA: false,
    GENERAL: [
      {
        AgentID: "ROOT",
        Login: "ROOT",
        Level: 1,
        AgentType: "A",
        SeqNumber: 2,
      },
    ],
  });
};

test("refreshes only the pending key, with no write during preflight or a bad capture", async () => {
  const { store, writes } = createStore();
  const capture = async () => Response.json([]);
  await refreshPendingReport(store, capture, "A", false);
  await expect(
    refreshPendingReport(
      store,
      async () => new Response(null, { status: 401 }),
      "A",
      true,
    ),
  ).rejects.toThrow("ERR_PENDING_FEED");
  expect(writes).toEqual([]);
  const result = await refreshPendingReport(store, capture, "A", true);
  expect(result.object.verified).toBe(true);
  expect(writes).toEqual([pending]);
});
test("checks the directory pair before writing and does not refresh a recent complete pair", async () => {
  const { store, writes, objects } = createStore();
  await refreshDirectoryReports(store, hierarchy, scope, false);
  expect(writes).toEqual([]);
  await refreshDirectoryReports(store, hierarchy, scope, true);
  expect(writes).toEqual([index, tree]);
  expect(JSON.parse(objects[tree]!).observedAt).toBe(
    JSON.parse(objects[index]!).observedAt,
  );
  await expect(
    refreshDirectoryReports(
      store,
      async () => {
        throw new Error("unexpected fetch");
      },
      scope,
      true,
      true,
    ),
  ).resolves.toEqual({ current: true });
});
test("blocks a changed scope before publication and rejects missing predecessors", async () => {
  const { store, writes, objects } = createStore();
  objects[tree] = objects[tree]!.replace("ROOT", "OTHER");
  await expect(
    refreshDirectoryReports(store, hierarchy, scope, true),
  ).rejects.toThrow("ROOTS_CHANGED");
  delete objects[index];
  await expect(
    refreshDirectoryReports(store, hierarchy, scope, true),
  ).rejects.toThrow("MISSING_PREDECESSOR");
  expect(writes).toEqual([]);
});
test("rejects a lost conditional write or incorrect readback without a success receipt", async () => {
  const { store } = createStore();
  const capture = async () => Response.json([]);
  store.writeWithMetadata = async () => {
    throw new Error("412");
  };
  await expect(refreshPendingReport(store, capture, "A", true)).rejects.toThrow(
    "412",
  );
  store.writeWithMetadata = async () => 1;
  await expect(refreshPendingReport(store, capture, "A", true)).rejects.toThrow(
    "VERIFY",
  );
});
test("rejects unexpected buckets before fetching upstream", async () => {
  const { store } = createStore();
  await expect(
    refreshPendingReport(
      { ...store, bucket: "different" },
      async () => Response.json([]),
      "A",
      true,
    ),
  ).rejects.toThrow("BUCKET");
});
