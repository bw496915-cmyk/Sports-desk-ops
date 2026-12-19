import { describe, expect, test } from "bun:test";

import { GSID_SECRET } from "./fetch-bet-tally.ts";
import {
  deleteGsliveSecret,
  gsliveSecretStatus,
  normalizeGanchrowInput,
  normalizeGsidInput,
  setGsliveCookieHeader,
  setGsliveSecret,
  type SecretStore,
} from "./secrets_gslive.ts";

interface MemoryStore extends SecretStore {
  value: string | null;
  readonly calls: string[];
}

function memoryStore(initial: string | null = null): MemoryStore {
  const store: MemoryStore = {
    value: initial,
    calls: [],
    async get() {
      store.calls.push("get");
      return store.value;
    },
    async set(options) {
      store.calls.push(`set:${options.persist ?? "none"}`);
      store.value = options.value;
    },
    async delete() {
      store.calls.push("delete");
      store.value = null;
      return true;
    },
  };
  return store;
}

describe("secrets:gslive keychain helper", () => {
  test("status reports absent then stored without exposing the value", async () => {
    const store = memoryStore();
    expect(await gsliveSecretStatus(store)).toEqual({
      service: GSID_SECRET.service,
      name: GSID_SECRET.name,
      present: false,
    });

    expect(await setGsliveSecret("  fixture-session  ", store)).toBe("stored");
    expect(store.value).toBe("fixture-session");
    expect(store.calls).toContain("set:local");

    const status = await gsliveSecretStatus(store);
    expect(status.present).toBe(true);
    expect(JSON.stringify(status)).not.toContain("fixture-session");
  });

  test("an oversized value is refused before the keychain write", async () => {
    const store = memoryStore("existing");
    await expect(setGsliveSecret("x".repeat(2049), store)).rejects.toThrow(
      /2048/,
    );
    expect(store.calls).not.toContain("set:local");
  });

  test("empty input is refused and never written", async () => {
    const store = memoryStore("existing");
    expect(await setGsliveSecret("   \n", store)).toBe("empty");
    expect(store.value).toBe("existing");
    expect(store.calls).not.toContain("set");
  });

  test("delete clears the entry and status returns to absent", async () => {
    const store = memoryStore("fixture-session");
    expect(await deleteGsliveSecret(store)).toBe(true);
    expect((await gsliveSecretStatus(store)).present).toBe(false);
  });

  test("delete removes the pre-rename GSID entry too, so it cannot resurrect the session", async () => {
    const stored = new Set(["GSLIVE_SESSION_ID", "GSID"]);
    const store: SecretStore = {
      async get(options) {
        return stored.has(options.name) ? "fixture-session" : null;
      },
      async set() {},
      async delete(options) {
        return stored.delete(options.name);
      },
    };
    expect(await deleteGsliveSecret(store)).toBe(true);
    expect(stored.size).toBe(0);
    expect((await gsliveSecretStatus(store)).present).toBe(false);
  });

  test("a session stored under the pre-rename name reads as stored", async () => {
    const store: SecretStore = {
      async get(options) {
        return options.name === "GSID" ? "fixture-session" : null;
      },
      async set() {},
      async delete() {
        return false;
      },
    };
    expect((await gsliveSecretStatus(store)).present).toBe(true);
  });

  test("an unreadable keychain reports absent, not stored", async () => {
    const store: SecretStore = {
      async get() {
        throw new Error("keychain locked");
      },
      async set() {},
      async delete() {
        return false;
      },
    };
    expect((await gsliveSecretStatus(store)).present).toBe(false);
  });

  test("normalizes raw values and full Cookie headers through Bun.CookieMap", async () => {
    expect(normalizeGsidInput("  raw-gsid  ")).toBe("raw-gsid");
    expect(normalizeGsidInput("GSID=header-gsid; _ga=GA1.2.3")).toBe(
      "header-gsid",
    );
    expect(normalizeGanchrowInput("  raw-gate  ")).toBe("raw-gate");
    expect(
      normalizeGanchrowInput("ganchrowSessionId=header-gate; GSID=header-gsid"),
    ).toBe("header-gate");
    expect(
      normalizeGanchrowInput("x-gs-session=header-xgate; GSID=header-gsid"),
    ).toBe("header-xgate");
    expect(() => normalizeGsidInput("_ga=GA1.2.3")).toThrow(/GSID/);
    expect(() => normalizeGanchrowInput("GSID=header-gsid")).toThrow(
      /ganchrowSessionId/,
    );

    const store = memoryStore();
    expect(await setGsliveSecret("GSID=header-gsid; _ga=GA1.2.3", store)).toBe(
      "stored",
    );
    expect(store.value).toBe("header-gsid");
  });

  test("stores the full Cookie header under the canonical full-header secret", async () => {
    const values = new Map<string, string>();
    const store: SecretStore = {
      async get(options) {
        return values.get(`${options.service}/${options.name}`) ?? null;
      },
      async set(options) {
        values.set(`${options.service}/${options.name}`, options.value);
      },
      async delete(options) {
        return values.delete(`${options.service}/${options.name}`);
      },
    };
    expect(
      await setGsliveCookieHeader(
        "GSID=header-gsid; _ga=GA1.2.3; cf_clearance=clearance",
        store,
      ),
    ).toBe("stored");
    expect(values.get("com.bookdeskops.sportsdesk/GSID_COOKIE")).toBe(
      "GSID=header-gsid; _ga=GA1.2.3; cf_clearance=clearance",
    );
    expect(await setGsliveCookieHeader("raw-gsid-only", store)).toBe(
      "not-cookie-header",
    );
  });
});
