import { describe, expect, test } from "bun:test";
import { R2PreconditionFailedError } from "../lib/r2_s3_client.ts";
import {
  adaptR2S3Client,
  createHmacManifestSigner,
  fetchVerifiedManualPdf,
  manifestGenerationKey,
  manifestSignerFromEnv,
  MANUAL_URL,
  MANIFEST_KEY,
  ManualPdfError,
  parseCliArgs,
  publicAccessHeadersFromEnv,
  publishManualArtifactToR2,
  runManualPdfCli,
  validatePdfStructure,
  type FetchLikeResponse,
  type ManifestSigner,
  type ManualPdfErrorCode,
  type R2S3ClientLike,
  type ReplayTransportLike,
} from "./fetch_manual_agent_pdf.ts";

function buildValidPdfBytes(tag: string): Uint8Array {
  const enc = new TextEncoder();
  const header = "%PDF-1.7\n";
  const obj1 = "1 0 obj\n<< /Type /Catalog /Tag (" + tag + ") >>\nendobj\n";
  const obj2 = "2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n";
  const prefix = header + obj1 + obj2;
  const xrefOffset = enc.encode(prefix).byteLength;
  const obj1Offset = enc.encode(header).byteLength;
  const obj2Offset = enc.encode(header + obj1).byteLength;
  const xref =
    "xref\n0 3\n" +
    "0000000000 65535 f \n" +
    String(obj1Offset).padStart(10, "0") +
    " 00000 n \n" +
    String(obj2Offset).padStart(10, "0") +
    " 00000 n \n";
  const trailer =
    "trailer\n<< /Size 3 /Root 1 0 R >>\n" +
    "startxref\n" +
    xrefOffset +
    "\n%%EOF\n";
  return enc.encode(prefix + xref + trailer);
}

function sha256Hex(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

function makeResponse(init: {
  status?: number;
  url?: string;
  headers?: Record<string, string>;
  body?: Uint8Array;
}): FetchLikeResponse {
  const status = init.status ?? 200;
  const bytes = init.body ?? new Uint8Array(0);
  return {
    ok: status >= 200 && status < 300,
    status,
    url: init.url ?? MANUAL_URL,
    headers: new Headers(init.headers),
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        if (bytes.byteLength > 0) controller.enqueue(bytes);
        controller.close();
      },
    }),
    async arrayBuffer() {
      return bytes.slice().buffer as ArrayBuffer;
    },
  };
}

async function expectCode(
  promise: Promise<unknown>,
  code: ManualPdfErrorCode,
): Promise<ManualPdfError> {
  try {
    await promise;
    throw new Error("Expected ManualPdfError " + code);
  } catch (err) {
    expect(err).toBeInstanceOf(ManualPdfError);
    if (!(err instanceof ManualPdfError)) throw err;
    expect(err.code).toBe(code);
    return err;
  }
}

interface StoredObject {
  body: Uint8Array;
  etag: string;
  type: string;
  metadata: Record<string, string> | undefined;
}

class FakeR2 implements R2S3ClientLike {
  readonly objects = new Map<string, StoredObject>();
  readonly bucket = "sportsdesk-ops-reports";
  readonly publicBase = "https://pub.test";
  private seq = 1;
  weakManifestETag = false;
  casConflict = false;
  corruptChunk = false;
  corruptManifestJson = false;
  transientFailures = 0;
  readonly writeTypes: string[] = [];

  async headEtag(key: string): Promise<string | null> {
    const obj = this.objects.get(key);
    if (!obj) return null;
    if (this.weakManifestETag && key === MANIFEST_KEY) return "W/" + obj.etag;
    return obj.etag;
  }

  async writeWithMetadata(
    key: string,
    body: Uint8Array | string,
    options: {
      type?: string;
      ifMatch?: string;
      ifNoneMatch?: string;
      metadata?: Record<string, string>;
    },
  ): Promise<{ etag: string }> {
    this.writeTypes.push(options.type ?? "missing");
    if (this.transientFailures > 0) {
      this.transientFailures -= 1;
      throw new Error("transient 503");
    }
    const existing = this.objects.get(key);
    if (options.ifNoneMatch === "*" && existing)
      throw new R2PreconditionFailedError(key);
    if (options.ifMatch !== undefined) {
      if (
        this.casConflict ||
        existing === undefined ||
        existing.etag !== options.ifMatch
      ) {
        throw new R2PreconditionFailedError(key);
      }
    }
    const bytes =
      typeof body === "string"
        ? new TextEncoder().encode(body)
        : new Uint8Array(body);
    const etag = '"etag-' + this.seq++ + '"';
    this.objects.set(key, {
      body: bytes,
      etag,
      type: options.type ?? "application/octet-stream",
      metadata: options.metadata,
    } satisfies StoredObject);
    return { etag };
  }

  file = (key: string) => {
    const objects = this.objects;
    return {
      get type() {
        return objects.get(key)?.type;
      },
      bytes: async () => {
        const obj = objects.get(key);
        if (!obj) throw new Error("NoSuchKey");
        if (this.corruptChunk && key.startsWith("chunks/"))
          return new Uint8Array([1, 2, 3]);
        if (this.corruptManifestJson && key === MANIFEST_KEY) {
          return new TextEncoder().encode("{bad-json");
        }
        return obj.body;
      },
    };
  };

  async stat(key: string) {
    const obj = this.objects.get(key);
    if (!obj) return null;
    return { etag: obj.etag, size: obj.body.byteLength };
  }
}

const noopSleep = async (): Promise<void> => {};

function readStoredJson(fake: FakeR2, key: string): Record<string, unknown> {
  const object = fake.objects.get(key);
  if (object === undefined) throw new Error("Missing stored object: " + key);
  const parsed: unknown = JSON.parse(new TextDecoder().decode(object.body));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Stored object is not a JSON object: " + key);
  }
  return parsed as Record<string, unknown>;
}

function writeStoredJson(fake: FakeR2, key: string, value: unknown): void {
  const object = fake.objects.get(key);
  if (object === undefined) throw new Error("Missing stored object: " + key);
  fake.objects.set(key, {
    ...object,
    body: new TextEncoder().encode(JSON.stringify(value, null, 2)),
  });
}

function withoutLineage(
  value: Record<string, unknown>,
): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === "previousGenerationKey" || key === "previousSha256") continue;
    copy[key] = entry;
  }
  return copy;
}

const directHeaders = (bytes: Uint8Array) => ({
  "content-type": "application/pdf",
  "content-length": String(bytes.byteLength),
  etag: '"cf-1"',
  "cache-control": "public, max-age=14400",
});

describe("fetch_manual_agent_pdf", () => {
  test("fetches and validates a pinned PDF from the direct path", async () => {
    const pdf = buildValidPdfBytes("direct");
    const hash = sha256Hex(pdf);
    const artifact = await fetchVerifiedManualPdf({
      expectedSha256: hash,
      sleep: noopSleep,
      directFetch: async () =>
        makeResponse({ headers: directHeaders(pdf), body: pdf }),
    });
    expect(artifact.sha256).toBe(hash);
    expect(artifact.authMode).toBe("unauthenticated");
    expect(artifact.pdfVersion).toBe("1.7");
    expect(artifact.upstreamETag).toBe('"cf-1"');
    expect(swapValidate(pdf)).toBe("1.7");
  });

  test("falls back to replay, retries, and closes the transport", async () => {
    const pdf = buildValidPdfBytes("replay");
    const hash = sha256Hex(pdf);
    let closed = false;
    let attempts = 0;
    const transport: ReplayTransportLike = {
      async fetch() {
        attempts += 1;
        if (attempts === 1) return makeResponse({ status: 503 });
        return makeResponse({
          headers: { "content-type": "application/pdf" },
          body: pdf,
        });
      },
      close() {
        closed = true;
      },
    };
    const artifact = await fetchVerifiedManualPdf({
      expectedSha256: hash,
      sleep: noopSleep,
      directFetch: async () => {
        throw new Error("ECONNRESET");
      },
      createReplayTransport: async () => transport,
    });
    expect(artifact.authMode).toBe("replay-session");
    expect(attempts).toBe(2);
    expect(closed).toBe(true);
  });

  test("rejects cross-origin redirects before creating a replay transport", async () => {
    let created = false;
    await expectCode(
      fetchVerifiedManualPdf({
        sleep: noopSleep,
        directFetch: async () =>
          makeResponse({
            status: 302,
            headers: { location: "https://evil.example/x" },
          }),
        createReplayTransport: async () => {
          created = true;
          return { fetch: async () => makeResponse({}) };
        },
      }),
      "ORIGIN_VIOLATION",
    );
    expect(created).toBe(false);
  });

  test("returns structured validation codes", async () => {
    const valid = buildValidPdfBytes("structured");
    const badHash = await expectCode(
      fetchVerifiedManualPdf({
        expectedSha256: "f".repeat(64),
        sleep: noopSleep,
        directFetch: async () =>
          makeResponse({ headers: directHeaders(valid), body: valid }),
        createReplayTransport: async () => ({
          fetch: async () => makeResponse({ status: 403 }),
        }),
      }),
      "FETCH_EXHAUSTED",
    );
    expect(badHash.details?.directCode).toBe("SHA256_MISMATCH");

    const badType = await expectCode(
      fetchVerifiedManualPdf({
        expectedSha256: null,
        sleep: noopSleep,
        directFetch: async () =>
          makeResponse({
            headers: { "content-type": "text/html" },
            body: valid,
          }),
        createReplayTransport: async () => ({
          fetch: async () => makeResponse({ status: 403 }),
        }),
      }),
      "FETCH_EXHAUSTED",
    );
    expect(badType.details?.directCode).toBe("INVALID_CONTENT_TYPE");

    const noEof = new TextEncoder().encode(
      "%PDF-1.7\n1 0 obj\n<<>>\nendobj\nstartxref\n9\n",
    );
    const eof = await expectCode(
      fetchVerifiedManualPdf({
        expectedSha256: null,
        sleep: noopSleep,
        directFetch: async () =>
          makeResponse({
            headers: { "content-type": "application/pdf" },
            body: noEof,
          }),
        createReplayTransport: async () => ({
          fetch: async () => makeResponse({ status: 403 }),
        }),
      }),
      "FETCH_EXHAUSTED",
    );
    expect(eof.details?.directCode).toBe("MISSING_PDF_EOF");

    const badXref = new TextEncoder().encode(
      "%PDF-1.7\n1 0 obj\n<<>>\nendobj\nstartxref\n9\n%%EOF\n",
    );
    const xref = await expectCode(
      fetchVerifiedManualPdf({
        expectedSha256: null,
        sleep: noopSleep,
        directFetch: async () =>
          makeResponse({
            headers: { "content-type": "application/pdf" },
            body: badXref,
          }),
        createReplayTransport: async () => ({
          fetch: async () => makeResponse({ status: 403 }),
        }),
      }),
      "FETCH_EXHAUSTED",
    );
    expect(xref.details?.directCode).toBe("INVALID_PDF_STARTXREF");
  });

  test("adapts the real R2 type option and publishes with CAS/readback", async () => {
    const pdf = buildValidPdfBytes("publish");
    const hash = sha256Hex(pdf);
    const fake = new FakeR2();
    const r2 = adaptR2S3Client(fake);
    const artifact = await fetchVerifiedManualPdf({
      expectedSha256: hash,
      sleep: noopSleep,
      directFetch: async () =>
        makeResponse({ headers: directHeaders(pdf), body: pdf }),
    });

    const result = await publishManualArtifactToR2(r2, artifact, {
      writeId: "00112233445566778899aabbccddeeff",
      sleep: noopSleep,
    });
    expect(result.chunkWriteStatus).toBe("created");
    expect(result.manifestWriteStatus).toBe("created");
    expect(result.manifestETag).toBe('"etag-3"');
    expect(result.manifest.generationKey).toContain(hash);
    expect(result.generationWriteStatus).toBe("created");
    expect(result.manifest.upstreamETag).toBe('"cf-1"');
    expect(fake.writeTypes).toContain("application/pdf");
    expect(fake.objects.get("chunks/" + hash + ".bin")?.type).toBe(
      "application/pdf",
    );
  });

  test("412 chunk is verified, weak ETags and CAS conflicts fail closed", async () => {
    const pdf = buildValidPdfBytes("cas");
    const hash = sha256Hex(pdf);
    const fake = new FakeR2();
    const r2 = adaptR2S3Client(fake);
    const artifact = await fetchVerifiedManualPdf({
      expectedSha256: hash,
      sleep: noopSleep,
      directFetch: async () =>
        makeResponse({ headers: directHeaders(pdf), body: pdf }),
    });

    await fake.writeWithMetadata("chunks/" + hash + ".bin", pdf, {
      type: "application/pdf",
      metadata: { sha256: hash },
    });
    await fake.writeWithMetadata(MANIFEST_KEY, "{}", {
      type: "application/json",
    });

    const existing = await publishManualArtifactToR2(r2, artifact, {
      sleep: noopSleep,
    });
    expect(existing.chunkWriteStatus).toBe("already-present");

    fake.corruptChunk = true;
    await expectCode(
      publishManualArtifactToR2(r2, artifact, { sleep: noopSleep }),
      "CHUNK_READBACK_MISMATCH",
    );
    fake.corruptChunk = false;

    fake.weakManifestETag = true;
    await expectCode(
      publishManualArtifactToR2(r2, artifact, { sleep: noopSleep }),
      "INVALID_ETAG",
    );
    fake.weakManifestETag = false;

    // Force a real CAS attempt: the live manifest must no longer match the artifact.
    await fake.writeWithMetadata(
      MANIFEST_KEY,
      JSON.stringify({ schemaVersion: 1, sha256: "stale", writeId: "stale" }),
      { type: "application/json" },
    );
    fake.casConflict = true;
    await expectCode(
      publishManualArtifactToR2(r2, artifact, { sleep: noopSleep }),
      "MANIFEST_CAS_CONFLICT",
    );
    fake.casConflict = false;

    fake.corruptManifestJson = true;
    await expectCode(
      publishManualArtifactToR2(r2, artifact, { sleep: noopSleep }),
      "MANIFEST_READBACK_INVALID",
    );
    fake.corruptManifestJson = false;

    fake.transientFailures = 1;
    const retried = await publishManualArtifactToR2(r2, artifact, {
      sleep: noopSleep,
    });
    expect(retried.manifest.sha256).toBe(hash);
  });

  test("second publish is a verified manifest no-op", async () => {
    const pdf = buildValidPdfBytes("idempotent");
    const hash = sha256Hex(pdf);
    const fake = new FakeR2();
    const r2 = adaptR2S3Client(fake);
    const artifact = await fetchVerifiedManualPdf({
      expectedSha256: hash,
      sleep: noopSleep,
      directFetch: async () =>
        makeResponse({ headers: directHeaders(pdf), body: pdf }),
    });

    const first = await publishManualArtifactToR2(r2, artifact, {
      writeId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      sleep: noopSleep,
    });
    const second = await publishManualArtifactToR2(r2, artifact, {
      writeId: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      sleep: noopSleep,
    });

    expect(first.manifestWriteStatus).toBe("created");
    expect(second.chunkWriteStatus).toBe("already-present");
    expect(second.manifestWriteStatus).toBe("unchanged");
    expect(second.manifestETag).toBe(first.manifestETag);
    expect(second.writeId).toBe(first.writeId);
    expect(second.generationWriteStatus).toBe("already-present");
    expect(fake.objects.size).toBe(3);
  });

  test("CLI dry-run and --sync-r2 use injected fetch hash and fake R2", async () => {
    const pdf = buildValidPdfBytes("cli");
    const hash = sha256Hex(pdf);
    const fake = new FakeR2();
    const lines: string[] = [];
    const fetchOptions = {
      expectedSha256: hash,
      sleep: noopSleep,
      directFetch: async () =>
        makeResponse({ headers: directHeaders(pdf), body: pdf }),
    };

    await runManualPdfCli([], {
      fetchOptions,
      writeStdout: (line) => lines.push(line),
    });
    expect(JSON.parse(lines[0] ?? "{}").mode).toBe("dry-run");
    expect(fake.objects.size).toBe(0);

    await runManualPdfCli(["--sync-r2"], {
      fetchOptions,
      createR2Client: () => fake,
      publishOptions: {
        writeId: "ffeeddccbbaa99887766554433221100",
        sleep: noopSleep,
      },
      writeStdout: (line) => lines.push(line),
    });
    expect(JSON.parse(lines[1] ?? "{}").mode).toBe("published");
    expect(fake.objects.has(MANIFEST_KEY)).toBe(true);
  });

  test("help, preflight, and verify are read-only modes", async () => {
    const pdf = buildValidPdfBytes("modes");
    const hash = sha256Hex(pdf);
    const fake = new FakeR2();
    const lines: string[] = [];
    let fetches = 0;
    const fetchOptions = {
      expectedSha256: hash,
      sleep: noopSleep,
      directFetch: async () => {
        fetches += 1;
        return makeResponse({ headers: directHeaders(pdf), body: pdf });
      },
    };

    await runManualPdfCli(["--help"], {
      fetchOptions,
      writeStdout: (line) => lines.push(line),
    });
    expect(lines[0]).toContain("--preflight");
    expect(fetches).toBe(0);

    await runManualPdfCli(["--preflight"], {
      fetchOptions,
      createR2Client: () => fake,
      dnsStats: () => ({
        cacheHitsCompleted: 0,
        cacheHitsInflight: 0,
        cacheMisses: 1,
        size: 1,
        errors: 0,
        totalCount: 1,
      }),
      writeStdout: (line) => lines.push(line),
    });
    expect(fetches).toBe(0);
    const preflight = JSON.parse(lines[1] ?? "{}");
    expect(preflight.mode).toBe("preflight");
    expect(preflight.writes).toBe(0);
    expect(preflight.manifestETag).toBeNull();
    expect(preflight.dns.cacheMisses).toBe(1);

    await runManualPdfCli(["--sync-r2"], {
      fetchOptions,
      createR2Client: () => fake,
      publishOptions: {
        writeId: "00112233445566778899aabbccddeeff",
        sleep: noopSleep,
      },
      writeStdout: (line) => lines.push(line),
    });

    await runManualPdfCli(["--verify"], {
      fetchOptions,
      createR2Client: () => fake,
      writeStdout: (line) => lines.push(line),
    });
    const verify = JSON.parse(lines[3] ?? "{}");
    expect(verify.mode).toBe("verify");
    expect(verify.ok).toBe(true);
    expect(verify.remote.chunkMatches).toBe(true);
    expect(verify.remote.manifestMatches).toBe(true);
    expect(fetches).toBe(2);
  });

  test("signs generation and latest manifests and verifies the signature", async () => {
    const pdf = buildValidPdfBytes("signed");
    const hash = sha256Hex(pdf);
    const fake = new FakeR2();
    const r2 = adaptR2S3Client(fake);
    const signer = createHmacManifestSigner(
      "0123456789abcdef0123456789abcdef",
      "test-key",
    );
    const artifact = await fetchVerifiedManualPdf({
      expectedSha256: hash,
      sleep: noopSleep,
      directFetch: async () =>
        makeResponse({ headers: directHeaders(pdf), body: pdf }),
    });

    const first = await publishManualArtifactToR2(r2, artifact, {
      writeId: "cccccccccccccccccccccccccccccccc",
      signer,
      sleep: noopSleep,
    });
    expect(first.manifest.signature?.keyId).toBe("test-key");
    expect(first.manifest.signature?.algorithm).toBe("hmac-sha256");
    expect(first.manifest.signature?.value.length).toBeGreaterThan(20);
    const generation = fake.objects.get(first.generationKey);
    expect(generation).toBeDefined();
    expect(
      JSON.parse(new TextDecoder().decode(generation?.body)).signature.keyId,
    ).toBe("test-key");

    const second = await publishManualArtifactToR2(r2, artifact, {
      writeId: "dddddddddddddddddddddddddddddddd",
      signer,
      sleep: noopSleep,
    });
    expect(second.manifestWriteStatus).toBe("unchanged");

    const goodPayload = new TextEncoder().encode("payload");
    const sig = await signer.sign(goodPayload);
    expect(await signer.verify?.(goodPayload, sig)).toBe(true);
    expect(await signer.verify?.(goodPayload, "bad")).toBe(false);
  });

  test("corrupt latest manifest fails closed instead of being replaced", async () => {
    const pdf = buildValidPdfBytes("corrupt-latest");
    const hash = sha256Hex(pdf);
    const fake = new FakeR2();
    const r2 = adaptR2S3Client(fake);
    await fake.writeWithMetadata(MANIFEST_KEY, "{not-json", {
      type: "application/json",
    });
    const before = fake.objects.get(MANIFEST_KEY);
    if (before === undefined) throw new Error("missing seeded manifest");
    const original = new Uint8Array(before.body);
    const artifact = await fetchVerifiedManualPdf({
      expectedSha256: hash,
      sleep: noopSleep,
      directFetch: async () =>
        makeResponse({ headers: directHeaders(pdf), body: pdf }),
    });

    await expectCode(
      publishManualArtifactToR2(r2, artifact, { sleep: noopSleep }),
      "MANIFEST_READBACK_INVALID",
    );
    const after = fake.objects.get(MANIFEST_KEY);
    expect(after?.body).toEqual(original);
    expect(fake.objects.has("chunks/" + hash + ".bin")).toBe(false);
  });

  test("signed manifests fail closed when the verifier has no signer", async () => {
    const pdf = buildValidPdfBytes("unsigned-verify");
    const hash = sha256Hex(pdf);
    const fake = new FakeR2();
    const r2 = adaptR2S3Client(fake);
    const signer = createHmacManifestSigner(
      "0123456789abcdef0123456789abcdef",
      "test-key",
    );
    const artifact = await fetchVerifiedManualPdf({
      expectedSha256: hash,
      sleep: noopSleep,
      directFetch: async () =>
        makeResponse({ headers: directHeaders(pdf), body: pdf }),
    });
    await publishManualArtifactToR2(r2, artifact, {
      writeId: "abcdefabcdefabcdefabcdefabcdefab",
      signer,
      sleep: noopSleep,
    });

    const fetchOptions = {
      expectedSha256: hash,
      sleep: noopSleep,
      directFetch: async () =>
        makeResponse({ headers: directHeaders(pdf), body: pdf }),
    };
    await expectCode(
      runManualPdfCli(["--verify"], {
        fetchOptions,
        createR2Client: () => fake,
        writeStdout: () => {},
      }),
      "MANIFEST_READBACK_INVALID",
    );

    const lines: string[] = [];
    await runManualPdfCli(["--verify"], {
      fetchOptions,
      createR2Client: () => fake,
      publishOptions: { signer },
      writeStdout: (line) => lines.push(line),
    });
    expect(JSON.parse(lines[0] ?? "{}").ok).toBe(true);
  });

  test("unsigned publish fails closed instead of stripping a signed latest", async () => {
    const pdf = buildValidPdfBytes("signed-downgrade");
    const hash = sha256Hex(pdf);
    const fake = new FakeR2();
    const r2 = adaptR2S3Client(fake);
    const signer = createHmacManifestSigner(
      "0123456789abcdef0123456789abcdef",
      "test-key",
    );
    const fetchOptions = {
      expectedSha256: hash,
      sleep: noopSleep,
      directFetch: async () =>
        makeResponse({ headers: directHeaders(pdf), body: pdf }),
    };
    const artifact = await fetchVerifiedManualPdf(fetchOptions);
    await publishManualArtifactToR2(r2, artifact, {
      writeId: "12121212121212121212121212121212",
      signer,
      sleep: noopSleep,
    });
    const signedBody = fake.objects.get(MANIFEST_KEY)?.body;
    expect(signedBody).toBeDefined();
    const writesBefore = fake.writeTypes.length;

    const err = await expectCode(
      publishManualArtifactToR2(r2, artifact, {
        writeId: "34343434343434343434343434343434",
        sleep: noopSleep,
      }),
      "CLI_USAGE_ERROR",
    );
    expect(err.message).toContain("signed");
    expect(err.details?.manifestKey).toBe(MANIFEST_KEY);
    expect(err.details?.keyId).toBe("test-key");
    // No chunk, generation, or latest write may happen before the refusal.
    expect(fake.writeTypes.length).toBe(writesBefore);
    expect(fake.objects.get(MANIFEST_KEY)?.body).toEqual(signedBody);
    expect(fake.objects.has(manifestGenerationKey(hash))).toBe(false);
  });

  test("verify rejects a signer without verify() with CLI_USAGE_ERROR", async () => {
    const pdf = buildValidPdfBytes("bad-signer");
    const hash = sha256Hex(pdf);
    const fake = new FakeR2();
    const fetchOptions = {
      expectedSha256: hash,
      sleep: noopSleep,
      directFetch: async () =>
        makeResponse({ headers: directHeaders(pdf), body: pdf }),
    };
    const malformedSigner = { keyId: "broken" } as unknown as ManifestSigner;
    const err = await expectCode(
      runManualPdfCli(["--verify"], {
        fetchOptions,
        createR2Client: () => fake,
        publishOptions: { signer: malformedSigner },
        writeStdout: () => {},
      }),
      "CLI_USAGE_ERROR",
    );
    expect(err.message).toContain("verify");
    expect(err.details?.keyId).toBe("broken");
  });

  test("generation keys remain injective for signer key IDs", () => {
    const hash = "a".repeat(64);
    expect(manifestGenerationKey(hash, "a/b")).not.toBe(
      manifestGenerationKey(hash, "a-b"),
    );
    expect(manifestGenerationKey(hash, "a/b")).toContain("a%2Fb");
  });

  test("signing key rotation creates a new generation without overwriting the old one", async () => {
    const pdf = buildValidPdfBytes("rotation");
    const hash = sha256Hex(pdf);
    const fake = new FakeR2();
    const r2 = adaptR2S3Client(fake);
    const signerA = createHmacManifestSigner(
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "key-a",
    );
    const signerB = createHmacManifestSigner(
      "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      "key-b",
    );
    const artifact = await fetchVerifiedManualPdf({
      expectedSha256: hash,
      sleep: noopSleep,
      directFetch: async () =>
        makeResponse({ headers: directHeaders(pdf), body: pdf }),
    });

    const first = await publishManualArtifactToR2(r2, artifact, {
      writeId: "11111111111111111111111111111111",
      signer: signerA,
      sleep: noopSleep,
    });
    const second = await publishManualArtifactToR2(r2, artifact, {
      writeId: "22222222222222222222222222222222",
      signer: signerB,
      sleep: noopSleep,
    });
    const third = await publishManualArtifactToR2(r2, artifact, {
      writeId: "33333333333333333333333333333333",
      signer: signerB,
      sleep: noopSleep,
    });

    expect(first.generationKey).toContain(".key-a.json");
    expect(first.manifest.previousGenerationKey).toBeNull();
    expect(first.manifest.previousSha256).toBeNull();
    expect(second.generationKey).toContain(".key-b.json");
    expect(second.manifest.previousGenerationKey).toBe(first.generationKey);
    expect(second.manifest.previousSha256).toBe(hash);
    expect(second.manifestWriteStatus).toBe("updated");
    expect(second.manifest.signature?.keyId).toBe("key-b");
    expect(third.manifestWriteStatus).toBe("unchanged");
    expect(fake.objects.has(first.generationKey)).toBe(true);
    expect(fake.objects.has(second.generationKey)).toBe(true);
    expect(fake.objects.size).toBe(4);

    const fetchOptions = {
      expectedSha256: hash,
      sleep: noopSleep,
      directFetch: async () =>
        makeResponse({ headers: directHeaders(pdf), body: pdf }),
    };
    const lines: string[] = [];
    await runManualPdfCli(["--verify"], {
      fetchOptions,
      createR2Client: () => fake,
      publishOptions: { signer: signerB },
      writeStdout: (line) => lines.push(line),
    });
    expect(JSON.parse(lines[0] ?? "{}").remote.lineageMatches).toBe(true);

    // Missing predecessor must fail the chain even when current objects are valid
    fake.objects.delete(first.generationKey);
    await expectCode(
      runManualPdfCli(["--verify"], {
        fetchOptions,
        createR2Client: () => fake,
        publishOptions: { signer: signerB },
        writeStdout: () => {},
      }),
      "MANIFEST_READBACK_INVALID",
    );
  });

  test("S3 verify rejects a generation whose lineage disagrees with latest", async () => {
    const pdf = buildValidPdfBytes("lineage-mismatch");
    const hash = sha256Hex(pdf);
    const fake = new FakeR2();
    const r2 = adaptR2S3Client(fake);
    const fetchOptions = {
      expectedSha256: hash,
      sleep: noopSleep,
      directFetch: async () =>
        makeResponse({ headers: directHeaders(pdf), body: pdf }),
    };
    const artifact = await fetchVerifiedManualPdf(fetchOptions);
    const published = await publishManualArtifactToR2(r2, artifact, {
      writeId: "56565656565656565656565656565656",
      sleep: noopSleep,
    });
    expect(published.manifest.previousGenerationKey).toBeNull();

    const generation = readStoredJson(fake, published.generationKey);
    generation.previousGenerationKey = manifestGenerationKey("f".repeat(64));
    generation.previousSha256 = "e".repeat(64);
    writeStoredJson(fake, published.generationKey, generation);

    const lines: string[] = [];
    await expectCode(
      runManualPdfCli(["--verify"], {
        fetchOptions,
        createR2Client: () => fake,
        writeStdout: (line) => lines.push(line),
      }),
      "MANIFEST_READBACK_INVALID",
    );
    const verify = JSON.parse(lines[0] ?? "{}");
    expect(verify.ok).toBe(false);
    expect(verify.remote.manifestMatches).toBe(true);
    expect(verify.remote.generationMatches).toBe(false);
  });

  test("legacy generation without lineage verifies when latest has no predecessor", async () => {
    const pdf = buildValidPdfBytes("legacy-no-predecessor");
    const hash = sha256Hex(pdf);
    const fake = new FakeR2();
    const r2 = adaptR2S3Client(fake);
    const fetchOptions = {
      expectedSha256: hash,
      sleep: noopSleep,
      directFetch: async () =>
        makeResponse({ headers: directHeaders(pdf), body: pdf }),
    };
    const artifact = await fetchVerifiedManualPdf(fetchOptions);
    const published = await publishManualArtifactToR2(r2, artifact, {
      writeId: "71717171717171717171717171717171",
      sleep: noopSleep,
    });
    expect(published.manifest.previousGenerationKey).toBeNull();
    writeStoredJson(
      fake,
      published.generationKey,
      withoutLineage(readStoredJson(fake, published.generationKey)),
    );

    const lines: string[] = [];
    await runManualPdfCli(["--verify"], {
      fetchOptions,
      createR2Client: () => fake,
      writeStdout: (line) => lines.push(line),
    });
    const verify = JSON.parse(lines[0] ?? "{}");
    expect(verify.ok).toBe(true);
    expect(verify.remote.generationMatches).toBe(true);
  });

  test("legacy generation lineage is rejected once latest records a predecessor", async () => {
    const pdfA = buildValidPdfBytes("legacy-predecessor-a");
    const hashA = sha256Hex(pdfA);
    const pdfB = buildValidPdfBytes("legacy-predecessor-b");
    const hashB = sha256Hex(pdfB);
    const fake = new FakeR2();
    const r2 = adaptR2S3Client(fake);
    const artifactA = await fetchVerifiedManualPdf({
      expectedSha256: hashA,
      sleep: noopSleep,
      directFetch: async () =>
        makeResponse({ headers: directHeaders(pdfA), body: pdfA }),
    });
    const artifactB = await fetchVerifiedManualPdf({
      expectedSha256: hashB,
      sleep: noopSleep,
      directFetch: async () =>
        makeResponse({ headers: directHeaders(pdfB), body: pdfB }),
    });
    await publishManualArtifactToR2(r2, artifactA, {
      writeId: "81818181818181818181818181818181",
      sleep: noopSleep,
    });
    const publishedB = await publishManualArtifactToR2(r2, artifactB, {
      writeId: "82828282828282828282828282828282",
      sleep: noopSleep,
    });
    expect(publishedB.manifest.previousGenerationKey).toBe(
      manifestGenerationKey(hashA),
    );
    writeStoredJson(
      fake,
      publishedB.generationKey,
      withoutLineage(readStoredJson(fake, publishedB.generationKey)),
    );

    const lines: string[] = [];
    await expectCode(
      runManualPdfCli(["--verify"], {
        fetchOptions: {
          expectedSha256: hashB,
          sleep: noopSleep,
          directFetch: async () =>
            makeResponse({ headers: directHeaders(pdfB), body: pdfB }),
        },
        createR2Client: () => fake,
        writeStdout: (line) => lines.push(line),
      }),
      "MANIFEST_READBACK_INVALID",
    );
    const verify = JSON.parse(lines[0] ?? "{}");
    expect(verify.remote.manifestMatches).toBe(true);
    expect(verify.remote.generationMatches).toBe(false);
    expect(verify.remote.lineageMatches).toBe(true);
  });

  test("--verify --public reads chunk, generation, and manifest from public base", async () => {
    const pdf = buildValidPdfBytes("public");
    const hash = sha256Hex(pdf);
    const fake = new FakeR2();
    const lines: string[] = [];
    const fetchOptions = {
      expectedSha256: hash,
      sleep: noopSleep,
      directFetch: async () =>
        makeResponse({ headers: directHeaders(pdf), body: pdf }),
    };
    const fetchPublic = (async (input: string | URL | Request) => {
      const url = String(input);
      const key = url.replace("https://pub.test/", "");
      const object = fake.objects.get(key);
      if (!object) return new Response("not found", { status: 404 });
      return new Response(object.body, { status: 200 });
    }) as typeof fetch;

    await runManualPdfCli(["--sync-r2"], {
      fetchOptions,
      createR2Client: () => fake,
      publishOptions: {
        writeId: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
        sleep: noopSleep,
      },
      writeStdout: (line) => lines.push(line),
    });
    await runManualPdfCli(["--verify", "--public"], {
      fetchOptions,
      createR2Client: () => fake,
      fetchPublic,
      writeStdout: (line) => lines.push(line),
    });

    const parsed = JSON.parse(lines[1] ?? "{}");
    expect(parsed.mode).toBe("verify");
    expect(parsed.public.ok).toBe(true);
    expect(parsed.public.chunkMatches).toBe(true);
    expect(parsed.public.generationMatches).toBe(true);
    expect(parsed.public.manifestMatches).toBe(true);
    expect(parsed.public.lineageMatches).toBe(true);
    expect(parsed.writes).toBe(0);
  });

  test("public verify reports lineage mismatch instead of http_error", async () => {
    const pdf = buildValidPdfBytes("public-lineage-mismatch");
    const hash = sha256Hex(pdf);
    const fake = new FakeR2();
    const r2 = adaptR2S3Client(fake);
    const fetchOptions = {
      expectedSha256: hash,
      sleep: noopSleep,
      directFetch: async () =>
        makeResponse({ headers: directHeaders(pdf), body: pdf }),
    };
    const artifact = await fetchVerifiedManualPdf(fetchOptions);
    const published = await publishManualArtifactToR2(r2, artifact, {
      writeId: "93939393939393939393939393939393",
      sleep: noopSleep,
    });
    const generation = readStoredJson(fake, published.generationKey);
    generation.previousGenerationKey = manifestGenerationKey("d".repeat(64));
    generation.previousSha256 = "c".repeat(64);
    writeStoredJson(fake, published.generationKey, generation);

    const fetchPublic = (async (input: string | URL | Request) => {
      const url = String(input);
      const key = url.replace("https://pub.test/", "");
      const object = fake.objects.get(key);
      if (!object) return new Response("not found", { status: 404 });
      return new Response(object.body, { status: 200 });
    }) as typeof fetch;

    const lines: string[] = [];
    await expectCode(
      runManualPdfCli(["--verify", "--public"], {
        fetchOptions,
        createR2Client: () => fake,
        fetchPublic,
        writeStdout: (line) => lines.push(line),
      }),
      "MANIFEST_READBACK_INVALID",
    );
    const verify = JSON.parse(lines[0] ?? "{}");
    expect(verify.ok).toBe(false);
    expect(verify.remote.generationMatches).toBe(false);
    expect(verify.public.ok).toBe(false);
    expect(verify.public.manifestMatches).toBe(true);
    expect(verify.public.generationMatches).toBe(false);
    expect(verify.public.access).toBe("lineage_mismatch");
  });

  test("env-driven signer and public access headers are opt-in", async () => {
    expect(manifestSignerFromEnv({})).toBeUndefined();
    const signer = manifestSignerFromEnv({
      F402_MANUAL_MANIFEST_HMAC_KEY: "0123456789abcdef0123456789abcdef",
      F402_MANUAL_MANIFEST_KEY_ID: "ops-key",
    });
    expect(signer?.keyId).toBe("ops-key");
    if (signer === undefined) throw new Error("expected signer");
    const payload = new TextEncoder().encode("payload");
    expect(await signer.verify?.(payload, await signer.sign(payload))).toBe(
      true,
    );

    expect(publicAccessHeadersFromEnv({})).toBeUndefined();
    expect(
      publicAccessHeadersFromEnv({
        F402_PUBLIC_ACCESS_CLIENT_ID: "id",
        F402_PUBLIC_ACCESS_CLIENT_SECRET: "secret",
      }),
    ).toEqual({
      "CF-Access-Client-Id": "id",
      "CF-Access-Client-Secret": "secret",
    });
  });

  test("streaming cap rejects oversized chunked bodies without Content-Length", async () => {
    const oversized = new Uint8Array(4096);
    const err = await expectCode(
      fetchVerifiedManualPdf({
        maxBytes: 32,
        expectedSha256: null,
        sleep: noopSleep,
        directFetch: async () => {
          const base = makeResponse({ body: oversized });
          return {
            ...base,
            headers: new Headers({ "content-type": "application/pdf" }),
          };
        },
        createReplayTransport: async () => ({
          fetch: async () => makeResponse({ status: 403 }),
        }),
      }),
      "FETCH_EXHAUSTED",
    );
    expect(err.details?.directCode).toBe("MAX_BYTES_EXCEEDED");
  });

  test("classifies bucket-level public 401 as PUBLIC_ACCESS_DISABLED", async () => {
    const pdf = buildValidPdfBytes("public-401");
    const hash = sha256Hex(pdf);
    const fake = new FakeR2();
    const fetchOptions = {
      expectedSha256: hash,
      sleep: noopSleep,
      directFetch: async () =>
        makeResponse({ headers: directHeaders(pdf), body: pdf }),
    };
    const fetchPublic = (async () =>
      new Response("This bucket cannot be viewed", {
        status: 401,
      })) as unknown as typeof fetch;

    const err = await expectCode(
      runManualPdfCli(["--verify", "--public"], {
        fetchOptions,
        createR2Client: () => fake,
        fetchPublic,
        writeStdout: () => {},
      }),
      "PUBLIC_ACCESS_DISABLED",
    );
    expect(err.details?.publicBase).toBe("https://pub.test");
  });

  test("parseCliArgs rejects conflicting modes and accepts explicit dry-run", async () => {
    expect(parseCliArgs(["--dry-run"]).mode).toBe("dry-run");
    expect(parseCliArgs(["--preflight"]).mode).toBe("preflight");
    expect(parseCliArgs(["--verify"]).mode).toBe("verify");
    expect(parseCliArgs(["--verify", "--public"]).publicVerify).toBe(true);
    expect(() => parseCliArgs(["--public"])).toThrow(ManualPdfError);
    expect(() => parseCliArgs(["--sync-r2", "--verify"])).toThrow(
      ManualPdfError,
    );
  });
});

function swapValidate(pdf: Uint8Array): string {
  return validatePdfStructure(pdf).pdfVersion;
}
