/**
 * @file tests/bun_154_api_deltas.test.ts
 * @description Pins the measured 1.4.5 deltas for WebCrypto SHA3/X25519/ML-KEM/ML-DSA, the Blob
 * parts input, and the `ws+unix://` URL scheme. Release-note prose is external; these assertions
 * are the runtime contract the desk can rely on.
 */

// @bun-behavior: bun-154-api-deltas

import { afterAll, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

function throwName(fn: () => unknown): string {
  try {
    fn();
    return "none";
  } catch (error) {
    return (error as { name?: string })?.name ?? "unknown";
  }
}

async function rejectionName(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return "none";
  } catch (error) {
    return (error as { name?: string })?.name ?? "unknown";
  }
}

const socketPath = join(tmpdir(), `bun-154-${process.pid}.sock`);
let server: ReturnType<typeof Bun.serve> | null = null;

afterAll(() => {
  server?.stop(true);
  rmSync(socketPath, { force: true });
});

describe("WebCrypto SHA3 (measured 2026-12-06)", () => {
  const message = new TextEncoder().encode("Hello, world!");

  test("SHA3-224 exists in node:crypto only", async () => {
    expect(crypto.createHash("sha3-224").update(message).digest("hex")).toBe(
      "6a33e22f20f16642697e8bd549ff7b759252ad56c05a1b0acc31dc69",
    );
    expect(
      crypto.getHashes().filter((hash) => hash.startsWith("sha3-")),
    ).toEqual(["sha3-224", "sha3-256", "sha3-384", "sha3-512"]);
    expect(await rejectionName(crypto.subtle.digest("SHA3-224", message))).toBe(
      "NotSupportedError",
    );
  });

  test("SHA3-256/384/512 agree between node:crypto and subtle", async () => {
    for (const bits of ["256", "384", "512"]) {
      const expected = crypto
        .createHash(`sha3-${bits}`)
        .update(message)
        .digest("hex");
      const digest = await crypto.subtle.digest(`SHA3-${bits}`, message);
      expect(Buffer.from(digest).toString("hex")).toBe(expected);
    }
  });
});

describe("X25519 deriveBits (measured 2026-12-06)", () => {
  test("null means full length; 0 means zero bits", async () => {
    const keyPair = (await crypto.subtle.generateKey("X25519", false, [
      "deriveBits",
    ])) as CryptoKeyPair;
    const remote = (await crypto.subtle.generateKey("X25519", false, [
      "deriveBits",
    ])) as CryptoKeyPair;
    const algorithm = { name: "X25519", public: remote.publicKey };

    expect(
      (await crypto.subtle.deriveBits(algorithm, keyPair.privateKey, 256))
        .byteLength,
    ).toBe(32);
    expect(
      (await crypto.subtle.deriveBits(algorithm, keyPair.privateKey, null))
        .byteLength,
    ).toBe(32);
    expect(
      (await crypto.subtle.deriveBits(algorithm, keyPair.privateKey, 0))
        .byteLength,
    ).toBe(0);
    expect(
      (await crypto.subtle.deriveBits(algorithm, keyPair.privateKey, 8))
        .byteLength,
    ).toBe(1);
  });

  test("small-order public keys are rejected", async () => {
    const keyPair = (await crypto.subtle.generateKey("X25519", false, [
      "deriveBits",
    ])) as CryptoKeyPair;
    const zero = await crypto.subtle.importKey(
      "raw",
      new Uint8Array(32),
      { name: "X25519" },
      false,
      [],
    );
    expect(
      await rejectionName(
        crypto.subtle.deriveBits(
          { name: "X25519", public: zero },
          keyPair.privateKey,
          256,
        ),
      ),
    ).toBe("OperationError");
  });
});

describe("ML-KEM and ML-DSA (measured 2026-12-06)", () => {
  test("ML-KEM-768 round-trips and rejects a tampered ciphertext without throwing", async () => {
    const kem = (await crypto.subtle.generateKey("ML-KEM-768", true, [
      "encapsulateBits",
      "decapsulateBits",
    ])) as CryptoKeyPair;
    const encapsulated = await (crypto.subtle as any).encapsulateBits(
      { name: "ML-KEM-768" },
      kem.publicKey,
    );
    const decapsulated = new Uint8Array(
      await (crypto.subtle as any).decapsulateBits(
        { name: "ML-KEM-768" },
        kem.privateKey,
        encapsulated.ciphertext,
      ),
    );
    expect(decapsulated).toEqual(
      new Uint8Array(encapsulated.sharedKey as ArrayBuffer),
    );
    expect(encapsulated.ciphertext.byteLength).toBe(1088);

    const tampered = new Uint8Array(encapsulated.ciphertext);
    tampered[0] = (tampered[0] ?? 0) ^ 0xff;
    const tamperedSecret = new Uint8Array(
      await (crypto.subtle as any).decapsulateBits(
        { name: "ML-KEM-768" },
        kem.privateKey,
        tampered,
      ),
    );
    expect(tamperedSecret).not.toEqual(decapsulated);
  });

  test("ML-DSA-65 signs and verifies; ML-KEM-512 is absent", async () => {
    const dsa = (await crypto.subtle.generateKey("ML-DSA-65", true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const data = new TextEncoder().encode("message");
    const signature = await crypto.subtle.sign(
      { name: "ML-DSA-65" },
      dsa.privateKey,
      data,
    );
    expect(
      await crypto.subtle.verify(
        { name: "ML-DSA-65" },
        dsa.publicKey,
        signature,
        data,
      ),
    ).toBe(true);

    expect(
      await rejectionName(
        crypto.subtle.generateKey("ML-KEM-512" as any, false, [
          "encapsulateBits",
          "decapsulateBits",
        ] as any),
      ),
    ).toBe("NotSupportedError");
  });
});

describe("Blob parts (measured 2026-12-06)", () => {
  test("only a real Array is accepted", () => {
    expect(() => new Blob(new Set(["a"]) as any)).toThrow("expects an Array");
    expect(() => new Blob(new Proxy(["a"], {}) as any)).toThrow(
      "expects an Array",
    );
    expect(
      () =>
        new Blob(
          (function* () {
            yield "a";
          })() as any,
        ),
    ).toThrow("expects an Array");
  });

  test("a typed array is a byte part, not an iterable of numbers", async () => {
    const blob = new Blob([new Uint8Array([97])]);
    expect(blob.size).toBe(1);
    expect(await blob.text()).toBe("a");
  });

  test("a part appended during conversion is not included", async () => {
    const parts: any[] = [];
    Object.defineProperty(parts, 0, {
      get() {
        parts.push("y");
        return "x";
      },
      enumerable: true,
      configurable: true,
    });
    parts.length = 1;
    expect(await new Blob(parts).text()).toBe("x");
    expect(parts.length).toBe(2);
  });
});

describe("ws+unix:// (measured 2026-12-06)", () => {
  test("connects over a Unix socket with Host localhost and a request path", async () => {
    rmSync(socketPath, { force: true });
    server = Bun.serve({
      unix: socketPath,
      fetch(request, server_) {
        const url = new URL(request.url);
        const data = {
          host: request.headers.get("host"),
          path: url.pathname,
          search: url.search,
        };
        if (server_.upgrade(request, { data })) return;
        return new Response("http");
      },
      websocket: {
        open(ws) {
          ws.send(JSON.stringify((ws as any).data));
        },
      },
    });

    const received = await new Promise<unknown>((resolve, reject) => {
      const socket = new WebSocket(`ws+unix://${socketPath}:/api/stream?x=1`);
      const timer = setTimeout(() => reject(new Error("timeout")), 3000);
      socket.onmessage = (event) => {
        clearTimeout(timer);
        resolve(JSON.parse(String(event.data)));
        socket.close();
      };
      socket.onerror = () => {
        clearTimeout(timer);
        reject(new Error("ws error"));
      };
    });

    expect(received).toEqual({
      host: "localhost",
      path: "/api/stream",
      search: "?x=1",
    });
  });

  test("relative socket paths and fragments are rejected", () => {
    expect(() => new WebSocket("ws+unix://relative.sock")).toThrow(SyntaxError);
    expect(() => new WebSocket(`ws+unix://${socketPath}#frag`)).toThrow(
      SyntaxError,
    );
  });
});
