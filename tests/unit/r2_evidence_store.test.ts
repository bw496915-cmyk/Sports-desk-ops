import { describe, expect, test } from "bun:test";
import { R2ManifestCasError } from "../../lib/r2_manifest_cas";
import { R2S3Client } from "../../lib/r2_s3_client";
import {
  buildEvidenceTarGzBundle,
  sha256Hex,
} from "../../src/server/evidence/evidence_archive";
import {
  createR2EvidenceStore,
  ERR_R2_EVIDENCE_CHUNK_DIGEST_MISMATCH,
} from "../../src/server/evidence/r2_evidence_store";
import { createEvidenceRoutes } from "../../src/server/routes/evidence_routes";

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02,
]);
const CSV_BYTES = new TextEncoder().encode(
  "ticket_no,stake_cents\n1001,2500\n",
);

type MockBucketObject = {
  body: Uint8Array;
  etag: string;
  contentType: string;
  metadata: Record<string, string>;
};

type RecordedRequest = {
  method: string;
  key: string;
  ifNoneMatch: string | null;
  ifMatch: string | null;
  authorization: string | null;
  writeId: string | null;
};

function createMockSigV4R2Fetch() {
  const objects = new Map<string, MockBucketObject>();
  const requests: RecordedRequest[] = [];
  let etagSeq = 0;

  const fetchImpl = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url,
    );
    const parts = url.pathname.replace(/^\/+/, "").split("/");
    const key = parts.slice(1).map(decodeURIComponent).join("/");
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);

    const ifNoneMatch = headers.get("if-none-match");
    const ifMatch = headers.get("if-match");

    requests.push({
      method,
      key,
      ifNoneMatch,
      ifMatch,
      authorization: headers.get("authorization"),
      writeId: headers.get("x-amz-meta-write-id"),
    });

    if (method === "HEAD") {
      const existing = objects.get(key);
      if (!existing) return new Response(null, { status: 404 });
      return new Response(null, {
        status: 200,
        headers: { etag: existing.etag },
      });
    }

    if (method === "GET") {
      const existing = objects.get(key);
      if (!existing) return new Response(null, { status: 404 });
      return new Response(existing.body, {
        status: 200,
        headers: {
          etag: existing.etag,
          "content-type": existing.contentType,
          "content-encoding": "identity",
        },
      });
    }

    if (method === "PUT") {
      const existing = objects.get(key);
      if (ifNoneMatch === "*" && existing !== undefined) {
        return new Response("PreconditionFailed", { status: 412 });
      }
      if (ifMatch !== null) {
        if (existing === undefined || existing.etag !== ifMatch) {
          return new Response("PreconditionFailed", { status: 412 });
        }
      }

      const bodyBytes =
        init?.body instanceof Uint8Array
          ? new Uint8Array(init.body)
          : new TextEncoder().encode(String(init?.body ?? ""));
      etagSeq += 1;
      const etag = `"etag-${etagSeq}"`;
      const meta: Record<string, string> = {};
      headers.forEach((v, k) => {
        if (k.startsWith("x-amz-meta-")) meta[k] = v;
      });
      objects.set(key, {
        body: bodyBytes,
        etag,
        contentType: headers.get("content-type") ?? "application/octet-stream",
        metadata: meta,
      });
      return new Response(null, { status: 200, headers: { etag } });
    }

    return new Response("MethodNotAllowed", { status: 405 });
  }) as typeof fetch;

  return { objects, requests, fetchImpl };
}

function createTestR2Client() {
  return R2S3Client.fromOptions({
    bucket: "test-desk-bucket",
    endpoint: "https://example-account.r2.cloudflarestorage.com",
    publicBase: "https://cdn.example.com",
    accessKeyId: "test-access-key",
    secretAccessKey: "test-secret-key",
  });
}

describe("SigV4 R2 evidence store adapter (chunks/<sha256>.bin + CAS)", () => {
  test("puts immutable chunks with If-None-Match: *, treats 412 as idempotent hit, and promotes manifest via If-Match", async () => {
    const mock = createMockSigV4R2Fetch();
    const client = createTestR2Client();
    let clockMs = Date.parse("2026-12-07T20:00:00.000Z");

    const store = createR2EvidenceStore({
      client,
      fetchImpl: mock.fetchImpl,
      nowMs: () => clockMs,
    });

    const pngSha = sha256Hex(PNG_BYTES);
    const csvSha = sha256Hex(CSV_BYTES);
    const ac = new AbortController();

    // Generation 1: manifest does not exist yet -> If-None-Match: *
    const first = await store.persistUploadDetailed(
      {
        customerId: "BD166",
        notes: { audit: "initial" },
        files: [
          {
            fieldName: "slip",
            originalFilename: "slip.png",
            mimeType: "image/png",
            byteLength: PNG_BYTES.byteLength,
            sha256: pngSha,
            bytes: PNG_BYTES,
          },
        ],
      },
      ac.signal,
    );

    expect(first.generation).toBe(1);
    expect(first.manifestKey).toBe("manifests/evidence/BD166/latest");
    expect(first.immutableKeys).toEqual([`chunks/${pngSha}.bin`]);
    expect(first.chunkRefs[0]?.idempotentHit).toBe(false);
    expect(first.newETag).toBe('"etag-3"');

    const chunkPut = mock.requests.find(
      (r) => r.method === "PUT" && r.key === `chunks/${pngSha}.bin`,
    );
    expect(chunkPut?.ifNoneMatch).toBe("*");
    expect(chunkPut?.authorization).toContain("AWS4-HMAC-SHA256");
    expect(chunkPut?.writeId).toBeTruthy();

    const gen1ManifestPut = mock.requests.find(
      (r) => r.method === "PUT" && r.key === "manifests/evidence/BD166/latest",
    );
    expect(gen1ManifestPut?.ifNoneMatch).toBe("*");
    expect(gen1ManifestPut?.ifMatch).toBeNull();

    // Generation 2: re-upload same PNG (412 idempotent hit) + new CSV, promoted with If-Match: "etag-3"
    clockMs += 60_000;
    const second = await store.persistUploadDetailed(
      {
        customerId: "BD166",
        notes: { audit: "follow-up" },
        files: [
          {
            fieldName: "slip",
            originalFilename: "slip.png",
            mimeType: "image/png",
            byteLength: PNG_BYTES.byteLength,
            sha256: pngSha,
            bytes: PNG_BYTES,
          },
          {
            fieldName: "wagers",
            originalFilename: "wagers.csv",
            mimeType: "text/csv",
            byteLength: CSV_BYTES.byteLength,
            sha256: csvSha,
            bytes: CSV_BYTES,
          },
        ],
      },
      ac.signal,
    );

    expect(second.generation).toBe(2);
    expect(second.chunkRefs[0]?.idempotentHit).toBe(true);
    expect(second.chunkRefs[1]?.idempotentHit).toBe(false);

    const manifestPuts = mock.requests.filter(
      (r) => r.method === "PUT" && r.key === "manifests/evidence/BD166/latest",
    );
    expect(manifestPuts).toHaveLength(2);
    expect(manifestPuts[1]?.ifMatch).toBe('"etag-3"');
    expect(manifestPuts[1]?.ifNoneMatch).toBeNull();

    // loadCustomerEvidence verifies chunk SHA-256s and returns both attachments
    const loaded = await store.loadCustomerEvidence("BD166", ac.signal);
    expect(loaded.customerSummary.generation).toBe(2);
    expect(loaded.customerSummary.recordCount).toBe(2);
    expect(loaded.attachments).toHaveLength(3);
  });

  test("rejects concurrent If-Match 412 on manifest promotion with ERR_R2_MANIFEST_CAS_REJECTED (409 on route)", async () => {
    const mock = createMockSigV4R2Fetch();
    const client = createTestR2Client();
    const pngSha = sha256Hex(PNG_BYTES);

    // Seed initial manifest
    const seedStore = createR2EvidenceStore({
      client,
      fetchImpl: mock.fetchImpl,
    });
    await seedStore.persistUploadDetailed(
      {
        customerId: "BD166",
        notes: {},
        files: [
          {
            fieldName: "slip",
            originalFilename: "slip.png",
            mimeType: "image/png",
            byteLength: PNG_BYTES.byteLength,
            sha256: pngSha,
            bytes: PNG_BYTES,
          },
        ],
      },
      new AbortController().signal,
    );

    // Inject a racing writer that bumps the manifest ETag right before each PUT to latest
    let raceSeq = 0;
    const racingFetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const url = new URL(
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url,
      );
      const method = (init?.method ?? "GET").toUpperCase();
      if (
        method === "PUT" &&
        url.pathname.endsWith("/manifests/evidence/BD166/latest")
      ) {
        const current = mock.objects.get("manifests/evidence/BD166/latest");
        if (current) {
          raceSeq += 1;
          current.etag = `"etag-raced-${raceSeq}"`;
        }
      }
      return mock.fetchImpl(input, init);
    }) as typeof fetch;

    const racedStore = createR2EvidenceStore({
      client,
      fetchImpl: racingFetch,
    });

    await expect(
      racedStore.persistUploadDetailed(
        {
          customerId: "BD166",
          notes: { note: "concurrent" },
          files: [
            {
              fieldName: "slip",
              originalFilename: "slip.png",
              mimeType: "image/png",
              byteLength: PNG_BYTES.byteLength,
              sha256: pngSha,
              bytes: PNG_BYTES,
            },
          ],
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow(R2ManifestCasError);

    // Verify route maps CAS 412 rejection to HTTP 409 Conflict
    const routes = createEvidenceRoutes(racedStore);
    const server = Bun.serve({ port: 0, routes });
    try {
      const form = new FormData();
      form.append(
        "attachment",
        new File([PNG_BYTES], "slip.png", { type: "image/png" }),
      );
      const res = await fetch(`${server.url}api/customers/BD166/evidence`, {
        method: "POST",
        body: form,
      });
      expect(res.status).toBe(409);
      const body = (await res.json()) as {
        ok: boolean;
        error: { code: string };
      };
      expect(body.ok).toBe(false);
      expect(body.error.code).toBe("ERR_R2_MANIFEST_CAS_REJECTED");
    } finally {
      server.stop(true);
    }
  });

  test("loadCustomerEvidence fails closed if stored chunk bytes fail SHA-256 verification", async () => {
    const mock = createMockSigV4R2Fetch();
    const client = createTestR2Client();
    const store = createR2EvidenceStore({
      client,
      fetchImpl: mock.fetchImpl,
    });

    const pngSha = sha256Hex(PNG_BYTES);
    await store.persistUploadDetailed(
      {
        customerId: "BD166",
        notes: {},
        files: [
          {
            fieldName: "slip",
            originalFilename: "slip.png",
            mimeType: "image/png",
            byteLength: PNG_BYTES.byteLength,
            sha256: pngSha,
            bytes: PNG_BYTES,
          },
        ],
      },
      new AbortController().signal,
    );

    // Tamper with stored chunk bytes in mock bucket
    const chunkObj = mock.objects.get(`chunks/${pngSha}.bin`);
    expect(chunkObj).toBeDefined();
    chunkObj!.body = new Uint8Array([0x00, 0x01, 0x02]);

    await expect(
      store.loadCustomerEvidence("BD166", new AbortController().signal),
    ).rejects.toThrow(ERR_R2_EVIDENCE_CHUNK_DIGEST_MISMATCH);
  });

  test("Idempotency-Key deduplicates retries without bumping manifest generation", async () => {
    const mock = createMockSigV4R2Fetch();
    const client = createTestR2Client();
    const store = createR2EvidenceStore({
      client,
      fetchImpl: mock.fetchImpl,
    });
    const routes = createEvidenceRoutes(store);
    const server = Bun.serve({ port: 0, routes });

    try {
      const makeForm = () => {
        const form = new FormData();
        form.append("note", "retry-safe");
        form.append(
          "attachment",
          new File([PNG_BYTES], "slip.png", { type: "image/png" }),
        );
        return form;
      };

      const res1 = await fetch(`${server.url}api/customers/BD166/evidence`, {
        method: "POST",
        headers: { "idempotency-key": "idem-upload-001" },
        body: makeForm(),
      });
      expect(res1.status).toBe(201);
      const body1 = (await res1.json()) as { recordId: string };

      const res2 = await fetch(`${server.url}api/customers/BD166/evidence`, {
        method: "POST",
        headers: { "idempotency-key": "idem-upload-001" },
        body: makeForm(),
      });
      expect(res2.status).toBe(201);
      const body2 = (await res2.json()) as { recordId: string };

      expect(body2.recordId).toBe(body1.recordId);

      const manifestPuts = mock.requests.filter(
        (r) =>
          r.method === "PUT" && r.key === "manifests/evidence/BD166/latest",
      );
      expect(manifestPuts).toHaveLength(1);
    } finally {
      server.stop(true);
    }
  });

  test("loadCustomerEvidence disambiguates colliding non-ASCII filenames and handles 404 manifest, missing chunk, and aborted signal", async () => {
    const mock = createMockSigV4R2Fetch();
    const client = createTestR2Client();
    const store = createR2EvidenceStore({
      client,
      fetchImpl: mock.fetchImpl,
    });

    // Empty customer (404 on manifest)
    const empty = await store.loadCustomerEvidence(
      "UNKNOWN99",
      new AbortController().signal,
    );
    expect(empty.customerSummary.generation).toBe(0);
    expect(empty.attachments).toEqual([]);

    // Aborted signal fails fast before any network call
    const aborted = new AbortController();
    aborted.abort(new Error("aborted-before-start"));
    await expect(
      store.loadCustomerEvidence("BD166", aborted.signal),
    ).rejects.toThrow("aborted-before-start");

    // Two distinct files whose non-ASCII names normalize to the same ASCII path (café.png & cafè.png)
    const pngB = new Uint8Array([...PNG_BYTES, 0x99]);
    await store.persistUploadDetailed(
      {
        customerId: "BD166",
        notes: {},
        files: [
          {
            fieldName: "a",
            originalFilename: "café.png",
            mimeType: "image/png",
            byteLength: PNG_BYTES.byteLength,
            sha256: sha256Hex(PNG_BYTES),
            bytes: PNG_BYTES,
          },
          {
            fieldName: "b",
            originalFilename: "cafè.png",
            mimeType: "image/png",
            byteLength: pngB.byteLength,
            sha256: sha256Hex(pngB),
            bytes: pngB,
          },
        ],
      },
      new AbortController().signal,
    );

    const loaded = await store.loadCustomerEvidence(
      "BD166",
      new AbortController().signal,
    );
    expect(loaded.attachments).toHaveLength(2);
    expect(loaded.attachments[0]?.rawPath).not.toBe(
      loaded.attachments[1]?.rawPath,
    );

    // Confirm bundle builds cleanly with zero duplicate-path collisions
    const built = await buildEvidenceTarGzBundle({
      customerId: "BD166",
      entries: loaded.attachments,
    });
    expect(built.manifest.entryCount).toBe(2);

    // Deleting a referenced chunk makes loadCustomerEvidence fail closed
    mock.objects.delete(`chunks/${sha256Hex(pngB)}.bin`);
    await expect(
      store.loadCustomerEvidence("BD166", new AbortController().signal),
    ).rejects.toThrow(R2ManifestCasError);
  });
});
