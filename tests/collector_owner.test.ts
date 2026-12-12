import { beforeAll, describe, expect, test } from "bun:test";
import { webcrypto } from "node:crypto";
import { createCollectorOwnerVerifier } from "../lib/collector_owner.ts";

const config = {
  issuer: "https://synthetic-team.cloudflareaccess.com",
  audience: "synthetic-app",
  owner: "owner@example.test",
};
let pair: webcrypto.CryptoKeyPair;
let otherPair: webcrypto.CryptoKeyPair;
let publicKey: webcrypto.JsonWebKey;
let otherKey: webcrypto.JsonWebKey;
const baseTime = 1_800_000_000_000;
const encode = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
const part = (value: unknown) =>
  encode(new TextEncoder().encode(JSON.stringify(value)));
const claims = () => ({
  iss: config.issuer,
  aud: [config.audience],
  email: config.owner,
  type: "app",
  sub: "synthetic-human",
  iat: baseTime / 1000 - 10,
  nbf: baseTime / 1000 - 10,
  exp: baseTime / 1000 + 7200,
});
async function token(
  payload: Record<string, unknown> = {},
  header: Record<string, unknown> = {},
  signingKey?: webcrypto.CryptoKey,
) {
  const content = `${part({ alg: "RS256", typ: "JWT", kid: "one", ...header })}.${part({ ...claims(), ...payload })}`;
  const signature = await webcrypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    signingKey ?? pair.privateKey,
    new TextEncoder().encode(content),
  );
  return `${content}.${encode(new Uint8Array(signature))}`;
}
const document = (
  keys = [{ ...publicKey, kid: "one", alg: "RS256", use: "sig" }],
) => Response.json({ keys });
beforeAll(async () => {
  const algorithm = {
    name: "RSASSA-PKCS1-v1_5" as const,
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256" as const,
  };
  pair = await webcrypto.subtle.generateKey(algorithm, true, [
    "sign",
    "verify",
  ]);
  otherPair = await webcrypto.subtle.generateKey(algorithm, true, [
    "sign",
    "verify",
  ]);
  publicKey = await webcrypto.subtle.exportKey("jwk", pair.publicKey);
  otherKey = await webcrypto.subtle.exportKey("jwk", otherPair.publicKey);
});

describe("collector owner verifier", () => {
  test("verifies only signed owner assertions and caches a single pinned-key request", async () => {
    const urls: string[] = [];
    const verify = createCollectorOwnerVerifier(config, {
      now: () => baseTime,
      fetchKeys: async (url) => {
        urls.push(url);
        return document();
      },
    });
    const valid = await token(
      {},
      {
        jku: "https://attacker.invalid/keys",
        x5u: "https://attacker.invalid/cert",
      },
    );
    expect(
      await Promise.all([verify(valid), verify(valid), verify(valid)]),
    ).toEqual([true, true, true]);
    expect(urls).toEqual([`${config.issuer}/cdn-cgi/access/certs`]);
    expect(await verify(await token({}, {}, otherPair.privateKey))).toBe(false);
    expect(await verify(valid + "x")).toBe(false);
  });
  test("accepts a signed Access assertion without typ only for the owner and application", async () => {
    const verify = createCollectorOwnerVerifier(config, {
      now: () => baseTime,
      fetchKeys: async () => document(),
    });
    const header = { typ: undefined };
    expect(await verify(await token({}, header))).toBe(true);
    expect(await verify(await token({}, header, otherPair.privateKey))).toBe(
      false,
    );
    for (const payload of [
      { type: "org" },
      { type: undefined },
      { aud: ["another-app"] },
      { email: "another@example.test" },
      { sub: "" },
      { service_token_id: "service" },
      { exp: baseTime / 1000 },
    ])
      expect(await verify(await token(payload, header))).toBe(false);
  });
  test("rejects wrong ownership, scope, nonhuman identities and token algorithms before fetching", async () => {
    let requests = 0;
    const verify = createCollectorOwnerVerifier(config, {
      now: () => baseTime,
      fetchKeys: async () => {
        requests++;
        return document();
      },
    });
    const invalidClaims = [
      { email: "another@example.test" },
      { iss: config.issuer + "/" },
      { aud: ["other"] },
      { aud: [config.audience, "other"] },
      { type: "org" },
      { sub: "" },
      { common_name: "service.access" },
      { service_token_id: "service" },
      { service_token_status: false },
      { exp: baseTime / 1000 },
      { iat: baseTime / 1000 + 1 },
      { nbf: baseTime / 1000 + 1 },
      { nbf: undefined },
      { iat: "1800000000" },
    ];
    for (const payload of invalidClaims)
      expect(await verify(await token(payload))).toBe(false);
    for (const header of [
      { alg: "none" },
      { alg: "HS256" },
      { typ: "other" },
      { typ: null },
      { typ: "" },
      { crit: [] },
      { b64: false },
      { kid: "" },
    ])
      expect(await verify(await token({}, header))).toBe(false);
    expect(requests).toBe(0);
  });
  test("rejects malformed and oversized assertions and invalid issuer configuration", async () => {
    let requests = 0;
    const options = {
      now: () => baseTime,
      fetchKeys: async () => {
        requests++;
        return document();
      },
    };
    for (const issuer of [
      config.issuer + "/",
      "http://synthetic-team.cloudflareaccess.com",
      "https://synthetic-team.cloudflareaccess.com.attacker.invalid",
      "https://a.b.cloudflareaccess.com",
      "https://synthetic-team.cloudflareaccess.com:443",
      "https://user@synthetic-team.cloudflareaccess.com",
    ]) {
      expect(
        await createCollectorOwnerVerifier(
          { ...config, issuer },
          options,
        )(await token()),
      ).toBe(false);
    }
    const verify = createCollectorOwnerVerifier(config, options);
    for (const value of ["", "a.b", "a.b.c", "x".repeat(16_385)])
      expect(await verify(value)).toBe(false);
    expect(requests).toBe(0);
  });
  test("rotates unknown kids with bounded refresh and refuses keys removed by rotation", async () => {
    let time = baseTime;
    let requests = 0;
    const verify = createCollectorOwnerVerifier(config, {
      now: () => time,
      fetchKeys: async () => {
        requests++;
        return requests === 1
          ? document()
          : document([{ ...otherKey, kid: "two", alg: "RS256", use: "sig" }]);
      },
    });
    const first = await token();
    const second = await token({}, { kid: "two" }, otherPair.privateKey);
    expect(await verify(first)).toBe(true);
    expect(await verify(second)).toBe(false);
    expect(requests).toBe(1);
    time += 30_000;
    expect(await verify(second)).toBe(true);
    expect(await verify(first)).toBe(false);
    expect(requests).toBe(2);
  });
  test("hard-expires cached keys and fails closed when refresh fails", async () => {
    let time = baseTime;
    let requests = 0;
    const verify = createCollectorOwnerVerifier(config, {
      now: () => time,
      fetchKeys: async () => {
        requests++;
        if (requests > 1) throw new Error("offline");
        return document();
      },
    });
    const valid = await token();
    expect(await verify(valid)).toBe(true);
    time += 300_000;
    expect(await verify(valid)).toBe(false);
    expect(await verify(valid)).toBe(false);
    expect(requests).toBe(2);
  });
  test("rejects ambiguous, oversized, malformed and non-RSA key documents", async () => {
    const valid = await token();
    for (const response of [
      new Response("denied", { status: 403 }),
      new Response("x".repeat(65_537)),
      Response.json({ keys: [] }),
      document([{ ...publicKey, kid: "one", alg: "HS256", use: "sig" }]),
      document([
        { ...publicKey, kid: "one", alg: "RS256", use: "sig" },
        { ...publicKey, kid: "one", alg: "RS256", use: "sig" },
      ]),
    ]) {
      const verify = createCollectorOwnerVerifier(config, {
        now: () => baseTime,
        fetchKeys: async () => response,
      });
      expect(await verify(valid)).toBe(false);
    }
  });
  test("times out an unresponsive key fetch", async () => {
    const verify = createCollectorOwnerVerifier(config, {
      now: () => baseTime,
      fetchKeys: () => new Promise<Response>(() => {}),
    });
    expect(await verify(await token())).toBe(false);
  }, 5000);
  test("cancels a stalled key response body at the deadline", async () => {
    let cancelled = false;
    const response = new Response(
      new ReadableStream<Uint8Array>({
        cancel() {
          cancelled = true;
        },
      }),
    );
    const verify = createCollectorOwnerVerifier(config, {
      now: () => baseTime,
      fetchKeys: async () => response,
    });
    expect(await verify(await token())).toBe(false);
    expect(cancelled).toBe(true);
  }, 5000);
});
