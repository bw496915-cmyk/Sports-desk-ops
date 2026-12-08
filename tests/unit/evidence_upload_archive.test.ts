import { describe, expect, test } from "bun:test";
import {
  assertSupportedManifestWireVersion,
  buildEvidenceTarGzBundle,
  ERR_ARCHIVE_DUPLICATE_PATH,
  ERR_ARCHIVE_INVALID_PATH,
  ERR_DOD_WIRE_VERSION,
  EVIDENCE_BUNDLE_WIRE_VERSION,
  normalizeAsciiArchivePath,
  redactForEvidence,
  serializeRedactedJsonEntry,
  sha256Hex,
  type EvidenceBundleManifest,
} from "../../src/server/evidence/evidence_archive";
import {
  ERR_OPS_UPLOAD_EMPTY,
  ERR_OPS_UPLOAD_MAGIC_MISMATCH,
  ERR_OPS_UPLOAD_UNSUPPORTED_TYPE,
  sniffEvidenceMime,
} from "../../src/server/evidence/magic_bytes";
import {
  createEvidenceRoutes,
  ERR_OPS_CUSTOMER_ID_INVALID,
  ERR_OPS_UPLOAD_BAD_MULTIPART,
  ERR_OPS_UPLOAD_TOO_MANY_PARTS,
} from "../../src/server/routes/evidence_routes";

const VALID_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01,
]);
const VALID_PDF_BYTES = new TextEncoder().encode(
  "%PDF-1.7\n1 0 obj\n<<>>\nendobj\n",
);
const VALID_CSV_BYTES = new TextEncoder().encode(
  "ticket_no,rot,stake_cents\n108492011,109,50000\n",
);
const NUL_BINARY_BYTES = new Uint8Array([0x41, 0x00, 0x42, 0x43]);

type MagicCase = {
  readonly id: string;
  readonly filename: string;
  readonly declaredMime: string;
  readonly bytes: Uint8Array;
  readonly ok: boolean;
  readonly expectedMime?: string;
  readonly expectedCode?: string;
};

const MAGIC_CASES = [
  {
    id: "valid-png",
    filename: "slip.png",
    declaredMime: "image/png",
    bytes: VALID_PNG_BYTES,
    ok: true,
    expectedMime: "image/png",
  },
  {
    id: "valid-pdf",
    filename: "statement.pdf",
    declaredMime: "application/pdf",
    bytes: VALID_PDF_BYTES,
    ok: true,
    expectedMime: "application/pdf",
  },
  {
    id: "valid-csv-octet-fallback",
    filename: "wagers.csv",
    declaredMime: "application/octet-stream",
    bytes: VALID_CSV_BYTES,
    ok: true,
    expectedMime: "text/csv",
  },
  {
    id: "reject-png-renamed-as-pdf",
    filename: "fake.pdf",
    declaredMime: "application/pdf",
    bytes: VALID_PNG_BYTES,
    ok: false,
    expectedCode: ERR_OPS_UPLOAD_MAGIC_MISMATCH,
  },
  {
    id: "reject-binary-nul-in-csv",
    filename: "poison.csv",
    declaredMime: "text/csv",
    bytes: NUL_BINARY_BYTES,
    ok: false,
    expectedCode: ERR_OPS_UPLOAD_UNSUPPORTED_TYPE,
  },
  {
    id: "reject-exe-extension",
    filename: "payload.exe",
    declaredMime: "application/octet-stream",
    bytes: VALID_CSV_BYTES,
    ok: false,
    expectedCode: ERR_OPS_UPLOAD_UNSUPPORTED_TYPE,
  },
] as const satisfies readonly MagicCase[];

type PathCase = {
  readonly id: string;
  readonly raw: string;
  readonly expected?: string;
  readonly shouldThrow: boolean;
};

const PATH_CASES = [
  {
    id: "ascii-nested",
    raw: "attachments/slip_01.png",
    expected: "attachments/slip_01.png",
    shouldThrow: false,
  },
  {
    id: "strip-non-ascii",
    raw: "attachments/café—票据.png",
    expected: "attachments/cafe_.png",
    shouldThrow: false,
  },
  { id: "reject-traversal", raw: "../etc/passwd", shouldThrow: true },
  {
    id: "reject-manifest-overwrite",
    raw: "manifest.json",
    shouldThrow: true,
  },
] as const satisfies readonly PathCase[];

describe("sniffEvidenceMime", () => {
  test.each(MAGIC_CASES)("$id :: $filename -> ok=$ok", (row) => {
    const res = sniffEvidenceMime(row.bytes, row.filename, row.declaredMime);
    expect(res.ok).toBe(row.ok);
    if (row.ok && res.ok) {
      expect(res.mime).toBe(row.expectedMime);
    } else if (!row.ok && !res.ok) {
      expect(res.code).toBe(row.expectedCode);
    }
  });
});

describe("Bun.Archive evidence bundle + redaction + SHA-256 manifest", () => {
  test.each(PATH_CASES)("$id :: $raw", (row) => {
    if (row.shouldThrow) {
      expect(() => normalizeAsciiArchivePath(row.raw)).toThrow();
      try {
        normalizeAsciiArchivePath(row.raw);
      } catch (err) {
        expect((err as { code?: string }).code).toBe(ERR_ARCHIVE_INVALID_PATH);
      }
      return;
    }
    expect(normalizeAsciiArchivePath(row.raw) as string).toBe(row.expected);
  });

  test("round-trips .tar.gz via Bun.Archive.files(), verifies SHA-256s, and redacts secrets", async () => {
    const summaryEntry = serializeRedactedJsonEntry("customer/summary.json", {
      customerId: "BD166",
      sessionToken: "secret-live-token",
      nested: { cookie: "f402_sid=abc", wagerCount: 9 },
    });

    const built = await buildEvidenceTarGzBundle({
      customerId: "BD166",
      entries: [
        summaryEntry,
        {
          rawPath: "attachments/évidence #1.png",
          mimeType: "image/png",
          bytes: VALID_PNG_BYTES,
        },
      ],
      wallTimeMs: Date.parse("2026-12-07T20:15:00.000Z"),
    });

    // Extract in memory using Bun.Archive(bytes).files()
    const extracted = await new Bun.Archive(built.archiveBytes).files();
    const manifestFile = extracted.get("manifest.json");
    expect(manifestFile).toBeDefined();

    const manifest = JSON.parse(
      await manifestFile!.text(),
    ) as EvidenceBundleManifest;
    expect(manifest.wireVersion).toBe(EVIDENCE_BUNDLE_WIRE_VERSION);
    expect(manifest.entryCount).toBe(2);
    expect(() =>
      assertSupportedManifestWireVersion(manifest.wireVersion),
    ).not.toThrow();

    // Every manifest entry exists in archive and matches byte-for-byte SHA-256
    for (const item of manifest.entries) {
      const f = extracted.get(item.path);
      expect(f).toBeDefined();
      const raw = await f!.bytes();
      expect(raw.byteLength).toBe(item.byteLength);
      expect(sha256Hex(raw)).toBe(item.sha256);
    }

    // Verify egress redaction stripped sessionToken and cookie
    const summaryText = await extracted.get("customer/summary.json")!.text();
    expect(summaryText).not.toContain("secret-live-token");
    expect(summaryText).not.toContain("f402_sid=abc");
    expect(summaryText).toContain('"[REDACTED]"');
  });

  test("redacts circular references without stack overflow, preserves shared DAG objects, and rejects unsupported wireVersion", () => {
    const shared = { market: "NFL", token: "secret-shared" };
    const dag = { primary: shared, mirror: shared };
    const redactedDag = redactForEvidence(dag) as {
      primary: { market: string; token: string };
      mirror: { market: string; token: string };
    };
    expect(redactedDag.primary).toEqual({ market: "NFL", token: "[REDACTED]" });
    expect(redactedDag.mirror).toEqual({ market: "NFL", token: "[REDACTED]" });

    const cycle: Record<string, unknown> = {
      customer: "BD166",
      apiKey: "k_live_123",
    };
    cycle.self = cycle;
    const redacted = redactForEvidence(cycle) as Record<string, unknown>;
    expect(redacted.apiKey).toBe("[REDACTED]");
    expect(redacted.self).toBe("[REDACTED_CIRCULAR]");

    try {
      assertSupportedManifestWireVersion(99);
      expect.unreachable();
    } catch (err) {
      expect((err as { code?: string }).code).toBe(ERR_DOD_WIRE_VERSION);
    }
  });

  test("POST upload + GET bundle.tar.gz handlers work end-to-end on Bun.serve", async () => {
    const storedAttachments: Array<{
      rawPath: string;
      mimeType: string;
      bytes: Uint8Array;
    }> = [];

    const routes = createEvidenceRoutes({
      async persistUpload(upload) {
        const immutableKeys: string[] = [];
        for (const f of upload.files) {
          storedAttachments.push({
            rawPath: `attachments/${f.originalFilename}`,
            mimeType: f.mimeType,
            bytes: f.bytes,
          });
          immutableKeys.push(`chunks/${f.sha256}.bin`);
        }
        return { recordId: "rec_test_01", immutableKeys };
      },
      async loadCustomerEvidence(customerId) {
        return {
          customerSummary: { customerId, authToken: "must-not-leak" },
          wagersSnapshot: [{ ticketNo: 108492011, rot: 109 }],
          attachments: storedAttachments,
        };
      },
    });

    const server = Bun.serve({ port: 0, routes });
    try {
      const form = new FormData();
      form.append("operatorNote", "BD166 collision audit");
      form.append(
        "attachment",
        new File([VALID_PNG_BYTES], "slip.png", { type: "image/png" }),
      );

      const uploadRes = await fetch(
        `${server.url}api/customers/BD166/evidence`,
        {
          method: "POST",
          body: form,
        },
      );
      expect(uploadRes.status).toBe(201);
      const uploadJson = (await uploadRes.json()) as {
        ok: boolean;
        immutableKeys: string[];
      };
      expect(uploadJson.ok).toBe(true);
      expect(uploadJson.immutableKeys[0]).toMatch(
        /^chunks\/[0-9a-f]{64}\.bin$/,
      );

      const bundleRes = await fetch(
        `${server.url}api/customers/BD166/evidence/bundle.tar.gz`,
      );
      expect(bundleRes.status).toBe(200);
      expect(bundleRes.headers.get("content-type")).toBe("application/gzip");

      const tarGzBytes = new Uint8Array(await bundleRes.arrayBuffer());
      expect(sha256Hex(tarGzBytes)).toBe(
        bundleRes.headers.get("x-evidence-sha256") ?? "",
      );
    } finally {
      server.stop(true);
    }
  });

  test("magic_bytes covers empty, JPEG, GZIP, ZIP, JSON, malformed JSON, invalid UTF-8, and MIME spoofing", () => {
    const emptyRes = sniffEvidenceMime(
      new Uint8Array(0),
      "empty.png",
      "image/png",
    );
    expect(emptyRes.ok).toBe(false);
    if (!emptyRes.ok) expect(emptyRes.code).toBe(ERR_OPS_UPLOAD_EMPTY);

    const jpgRes = sniffEvidenceMime(
      new Uint8Array([0xff, 0xd8, 0xff, 0xe0]),
      "photo.jpg",
      "image/jpeg",
    );
    expect(jpgRes).toEqual({ ok: true, mime: "image/jpeg" });

    const gzRes = sniffEvidenceMime(
      new Uint8Array([0x1f, 0x8b, 0x08, 0x00]),
      "dump.tar.gz",
      "application/gzip",
    );
    expect(gzRes).toEqual({ ok: true, mime: "application/gzip" });

    const zipLocal = sniffEvidenceMime(
      new Uint8Array([0x50, 0x4b, 0x03, 0x04]),
      "pack.zip",
      "application/zip",
    );
    expect(zipLocal).toEqual({ ok: true, mime: "application/zip" });

    const zipEmpty = sniffEvidenceMime(
      new Uint8Array([0x50, 0x4b, 0x05, 0x06]),
      "empty.zip",
      "application/zip",
    );
    expect(zipEmpty).toEqual({ ok: true, mime: "application/zip" });

    const validJson = sniffEvidenceMime(
      new TextEncoder().encode('{"ok":true}'),
      "meta.json",
      "application/json",
    );
    expect(validJson).toEqual({ ok: true, mime: "application/json" });

    const badJson = sniffEvidenceMime(
      new TextEncoder().encode("{not-json"),
      "broken.json",
      "application/json",
    );
    expect(badJson.ok).toBe(false);
    if (!badJson.ok) expect(badJson.code).toBe(ERR_OPS_UPLOAD_MAGIC_MISMATCH);

    const badUtf8 = sniffEvidenceMime(
      new Uint8Array([0xff, 0xfe, 0xfd]),
      "bad.txt",
      "text/plain",
    );
    expect(badUtf8.ok).toBe(false);
    if (!badUtf8.ok) expect(badUtf8.code).toBe(ERR_OPS_UPLOAD_UNSUPPORTED_TYPE);

    const declaredConflict = sniffEvidenceMime(
      VALID_PNG_BYTES,
      "slip.png",
      "image/jpeg",
    );
    expect(declaredConflict.ok).toBe(false);
    if (!declaredConflict.ok) {
      expect(declaredConflict.code).toBe(ERR_OPS_UPLOAD_MAGIC_MISMATCH);
    }
  });

  test("buildEvidenceTarGzBundle fails closed on colliding ASCII-normalized paths and redactForEvidence caps depth", async () => {
    try {
      await buildEvidenceTarGzBundle({
        customerId: "BD166",
        entries: [
          {
            rawPath: "attachments/café.png",
            mimeType: "image/png",
            bytes: VALID_PNG_BYTES,
          },
          {
            rawPath: "attachments/cafè.png",
            mimeType: "image/png",
            bytes: VALID_PNG_BYTES,
          },
        ],
      });
      expect.unreachable();
    } catch (err) {
      expect((err as { code?: string }).code).toBe(ERR_ARCHIVE_DUPLICATE_PATH);
    }

    let deep: Record<string, unknown> = { leaf: "ok" };
    for (let i = 0; i < 15; i += 1) {
      deep = { child: deep };
    }
    const redacted = redactForEvidence(deep) as Record<string, unknown>;
    let cursor: unknown = redacted;
    for (let i = 0; i < 12; i += 1) {
      cursor = (cursor as Record<string, unknown>).child;
    }
    expect(cursor).toBe("[REDACTED_MAX_DEPTH]");
  });

  test("evidence routes reject invalid customerId, non-multipart, spoofed MIME, too many parts, and bad Idempotency-Key", async () => {
    const routes = createEvidenceRoutes({
      async persistUpload() {
        return { recordId: "rec_unused", immutableKeys: [] };
      },
      async loadCustomerEvidence() {
        return { customerSummary: {}, wagersSnapshot: [], attachments: [] };
      },
    });

    const server = Bun.serve({ port: 0, routes });
    try {
      const badIdPost = await fetch(`${server.url}api/customers/!/evidence`, {
        method: "POST",
      });
      expect(badIdPost.status).toBe(400);
      expect(
        ((await badIdPost.json()) as { error: { code: string } }).error.code,
      ).toBe(ERR_OPS_CUSTOMER_ID_INVALID);

      const badIdGet = await fetch(
        `${server.url}api/customers/!/evidence/bundle.tar.gz`,
      );
      expect(badIdGet.status).toBe(400);

      const nonMultipart = await fetch(
        `${server.url}api/customers/BD166/evidence`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        },
      );
      expect(nonMultipart.status).toBe(415);
      expect(
        ((await nonMultipart.json()) as { error: { code: string } }).error.code,
      ).toBe(ERR_OPS_UPLOAD_BAD_MULTIPART);

      const badMultipart = await fetch(
        `${server.url}api/customers/BD166/evidence`,
        {
          method: "POST",
          headers: {
            "content-type": "multipart/form-data; boundary=missing-end",
          },
          body: "not-a-valid-multipart-body",
        },
      );
      expect(badMultipart.status).toBe(400);

      const spoofForm = new FormData();
      spoofForm.append(
        "file",
        new File([VALID_PNG_BYTES], "spoof.pdf", { type: "application/pdf" }),
      );
      const spoofRes = await fetch(
        `${server.url}api/customers/BD166/evidence`,
        {
          method: "POST",
          body: spoofForm,
        },
      );
      expect(spoofRes.status).toBe(415);
      expect(
        ((await spoofRes.json()) as { error: { code: string } }).error.code,
      ).toBe(ERR_OPS_UPLOAD_MAGIC_MISMATCH);

      const tooManyForm = new FormData();
      for (let i = 0; i < 25; i += 1) {
        tooManyForm.append(`note_${i}`, "ok");
      }
      const tooManyRes = await fetch(
        `${server.url}api/customers/BD166/evidence`,
        {
          method: "POST",
          body: tooManyForm,
        },
      );
      expect(tooManyRes.status).toBe(413);
      expect(
        ((await tooManyRes.json()) as { error: { code: string } }).error.code,
      ).toBe(ERR_OPS_UPLOAD_TOO_MANY_PARTS);

      const badIdemForm = new FormData();
      badIdemForm.append("note", "ok");
      const badIdemRes = await fetch(
        `${server.url}api/customers/BD166/evidence`,
        {
          method: "POST",
          headers: { "idempotency-key": "invalid key with spaces" },
          body: badIdemForm,
        },
      );
      expect(badIdemRes.status).toBe(400);
    } finally {
      server.stop(true);
    }
  });
});
