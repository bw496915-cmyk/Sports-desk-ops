import { describe, expect, test } from "bun:test";
import {
  type CustomerRecord,
  MAX_CUSTOMER_LIMIT,
  countBySource,
  customerStats,
  ensureCustomerSchema,
  escapeLikeSubstring,
  findCustomer,
  isCustomerSource,
  listCustomers,
  normalizeCustomerLimit,
  openCustomerIndex,
  searchCustomers,
  upsertCustomers,
} from "../lib/customer_index.ts";

function record(overrides: Partial<CustomerRecord>): CustomerRecord {
  return {
    id: "BGD101",
    source: "artifact",
    agent: "BIGDAD",
    name: "",
    updatedAt: "2026-11-01T00:00:00Z",
    ...overrides,
  };
}

describe("customer index", () => {
  test("keeps the same id under different sources and finds all of them", async () => {
    const db = openCustomerIndex();
    try {
      await ensureCustomerSchema(db);
      await upsertCustomers(db, [
        record({ id: "BGD101", source: "artifact", agent: "BIGDAD" }),
        record({ id: "BGD101", source: "demo-book", agent: "BIGDAD" }),
        record({ id: "RF2003", source: "demo-book", agent: "FAKEMONEY" }),
      ]);

      const found = await findCustomer(db, "BGD101");
      expect(found.map((row) => row.source)).toEqual(["artifact", "demo-book"]);
      expect(
        (await countBySource(db)).find((row) => row.source === "demo-book")
          ?.count,
      ).toBe(2);
    } finally {
      await db.close();
    }
  });

  test("re-indexing updates instead of duplicating", async () => {
    const db = openCustomerIndex();
    try {
      await ensureCustomerSchema(db);
      await upsertCustomers(db, [record({ name: "old" })]);
      await upsertCustomers(db, [record({ name: "new" })]);
      const rows = await findCustomer(db, "BGD101");
      expect(rows).toHaveLength(1);
      expect(rows[0]?.name).toBe("new");
    } finally {
      await db.close();
    }
  });

  test("lists by source and searches id, agent or name", async () => {
    const db = openCustomerIndex();
    try {
      await ensureCustomerSchema(db);
      await upsertCustomers(db, [
        record({ id: "BGD101", source: "artifact", agent: "BIGDAD" }),
        record({
          id: "RF2003",
          source: "demo-book",
          agent: "FAKEMONEY",
          name: "Rae Fox",
        }),
      ]);

      const artifacts = await listCustomers(db, { source: "artifact" });
      expect(artifacts.map((row) => row.id)).toEqual(["BGD101"]);

      expect((await searchCustomers(db, "fake")).map((row) => row.id)).toEqual([
        "RF2003",
      ]);
      expect((await searchCustomers(db, "rae")).map((row) => row.id)).toEqual([
        "RF2003",
      ]);
      expect((await searchCustomers(db, "2003")).map((row) => row.id)).toEqual([
        "RF2003",
      ]);
    } finally {
      await db.close();
    }
  });

  test("search text is literal: %, _ and \\ are not LIKE wildcards", async () => {
    const db = openCustomerIndex();
    try {
      await ensureCustomerSchema(db);
      await upsertCustomers(db, [
        record({
          id: "PCT101",
          source: "artifact",
          agent: "A_B",
          name: "100%_sharp\\peak",
        }),
        record({ id: "RF2003", source: "demo-book", agent: "FAKEMONEY" }),
      ]);

      expect((await searchCustomers(db, "%")).map((row) => row.id)).toEqual([
        "PCT101",
      ]);
      expect((await searchCustomers(db, "_")).map((row) => row.id)).toEqual([
        "PCT101",
      ]);
      expect((await searchCustomers(db, "A_B")).map((row) => row.id)).toEqual([
        "PCT101",
      ]);
      expect((await searchCustomers(db, "\\")).map((row) => row.id)).toEqual([
        "PCT101",
      ]);
      // An empty query is no query, not a match-everything pattern.
      expect(await searchCustomers(db, "")).toEqual([]);
      expect(await searchCustomers(db, "   ")).toEqual([]);
      expect(escapeLikeSubstring("100%_\\")).toBe("100\\%\\_\\\\");
    } finally {
      await db.close();
    }
  });

  test("limits are clamped to the interactive ceiling", async () => {
    expect(normalizeCustomerLimit(undefined)).toBe(20);
    expect(normalizeCustomerLimit(Number.NaN)).toBe(20);
    expect(normalizeCustomerLimit(Number.POSITIVE_INFINITY)).toBe(20);
    expect(normalizeCustomerLimit(0)).toBe(1);
    expect(normalizeCustomerLimit(-7)).toBe(1);
    expect(normalizeCustomerLimit(2.9)).toBe(2);
    expect(normalizeCustomerLimit(10 ** 9)).toBe(MAX_CUSTOMER_LIMIT);

    const db = openCustomerIndex();
    try {
      await ensureCustomerSchema(db);
      await upsertCustomers(
        db,
        Array.from({ length: MAX_CUSTOMER_LIMIT + 25 }, (_, i) =>
          record({ id: `id${i}`, source: "artifact", agent: "A" }),
        ),
      );
      expect(await listCustomers(db, { limit: 10 ** 9 })).toHaveLength(
        MAX_CUSTOMER_LIMIT,
      );
      expect(await searchCustomers(db, "id", 10 ** 9)).toHaveLength(
        MAX_CUSTOMER_LIMIT,
      );
    } finally {
      await db.close();
    }
  });

  test("agent filter applies in SQL for list, find and search", async () => {
    const db = openCustomerIndex();
    try {
      await ensureCustomerSchema(db);
      await upsertCustomers(db, [
        record({ id: "BGD101", source: "artifact", agent: "BIGDAD" }),
        record({ id: "BGD101", source: "demo-book", agent: "BIGDAD" }),
        record({ id: "RF2003", source: "demo-book", agent: "FAKEMONEY" }),
      ]);

      expect(
        (await listCustomers(db, { agentContains: "big" })).map(
          (row) => row.id,
        ),
      ).toEqual(["BGD101", "BGD101"]);
      expect(
        await findCustomer(db, "BGD101", { agentContains: "fake" }),
      ).toEqual([]);
      expect(
        (await findCustomer(db, "BGD101", { agentContains: "DAD" })).length,
      ).toBe(2);
      expect(
        (await searchCustomers(db, "BGD", 20, { agentContains: "fake" })).map(
          (row) => row.id,
        ),
      ).toEqual([]);
    } finally {
      await db.close();
    }
  });

  test("stats aggregate in SQL and empty ids are skipped on upsert", async () => {
    const db = openCustomerIndex();
    try {
      await ensureCustomerSchema(db);
      expect(
        await upsertCustomers(db, [record({ id: "", source: "artifact" })]),
      ).toBe(0);
      await upsertCustomers(db, [
        record({ id: "bgd101", source: "artifact", agent: "BIGDAD" }),
        record({ id: "BGD101", source: "demo-book", agent: "bigdad" }),
        record({ id: "LV1", source: "capture", agent: "" }),
      ]);

      const stats = await customerStats(db);
      expect(stats.records).toBe(3);
      expect(stats.distinctCustomerIds).toBe(2);
      expect(stats.distinctAgents).toBe(1);
      expect(stats.liveRecords).toBe(1);
      expect(isCustomerSource("live")).toBe(true);
      expect(isCustomerSource("bogus")).toBe(false);
    } finally {
      await db.close();
    }
  });

  test("a failing record rolls back the whole upsert batch", async () => {
    const db = openCustomerIndex();
    try {
      await ensureCustomerSchema(db);
      // Runtime-invalid row (null agent) after a valid one: nothing from the
      // batch may be indexed.
      const bad = record({
        id: "ATOM2",
        agent: null as unknown as string,
      });
      await expect(
        upsertCustomers(db, [record({ id: "ATOM1" }), bad]),
      ).rejects.toThrow();
      expect(await findCustomer(db, "ATOM1")).toEqual([]);
      expect(await listCustomers(db)).toEqual([]);
    } finally {
      await db.close();
    }
  });

  test("an empty index lists nothing rather than throwing", async () => {
    const db = openCustomerIndex();
    try {
      await ensureCustomerSchema(db);
      expect(await listCustomers(db)).toEqual([]);
      expect(await findCustomer(db, "missing")).toEqual([]);
    } finally {
      await db.close();
    }
  });
});
