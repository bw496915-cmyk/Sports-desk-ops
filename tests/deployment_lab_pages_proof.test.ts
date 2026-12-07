/**
 * @file tests/deployment_lab_pages_proof.test.ts
 * @description Pages /_proof round-trip, platform binding and fault matrix.
 */

import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  NonceReplayCache,
  createProbeNonceHex,
  keyringDocumentSchema,
  signBuildAttestation,
  verifyBuildAttestation,
  verifyProbeProof,
  type BuildAttestation,
  type KeyringDocument,
} from "../lib/deployment_lab/probe_proof.ts";
import {
  buildPagesBundleManifest,
  readPagesBundleEntries,
} from "../lib/deployment_lab/pages_manifest.ts";
import {
  createPagesProofDeps,
  handlePagesProofRequest,
  type PagesProofEnv,
} from "../lib/deployment_lab/pages_proof.ts";
import { onRequest } from "../functions/_proof.ts";

const RELEASE_ID = "c".repeat(40);
const AUTH = "pages-auth-token";

function keyPair(): {
  readonly publicB64Url: string;
  readonly privateB64Url: string;
} {
  const pair = generateKeyPairSync("ed25519");
  return {
    publicB64Url: Buffer.from(
      pair.publicKey.export({ format: "der", type: "spki" }),
    ).toString("base64url"),
    privateB64Url: Buffer.from(
      pair.privateKey.export({ format: "der", type: "pkcs8" }),
    ).toString("base64url"),
  };
}

interface Fixture {
  readonly env: PagesProofEnv;
  readonly keyring: KeyringDocument;
  readonly attestation: BuildAttestation;
  readonly artifactSha256: string;
  readonly nonce: string;
}

async function fixture(): Promise<Fixture> {
  const now = Date.now();
  const dist = mkdtempSync(join(tmpdir(), "pages-proof-"));
  writeFileSync(join(dist, "index.html"), "<!doctype html><title>desk</title>");
  mkdirSync(join(dist, "assets"), { recursive: true });
  writeFileSync(join(dist, "assets", "app.js"), "console.log('desk');");
  const entries = readPagesBundleEntries(dist);
  const manifest = buildPagesBundleManifest({
    entries,
    releaseId: RELEASE_ID,
    builtAtMs: now,
  });
  const probe = keyPair();
  const release = keyPair();
  const keyring = keyringDocumentSchema.parse({
    schemaVersion: 1,
    trustRootId: "root-1",
    keys: [
      {
        keyId: "pages-probe-1",
        keyRole: "probe",
        surface: "pages",
        publicKeyB64Url: probe.publicB64Url,
        status: "ACTIVE",
        notBeforeMs: now - 60_000,
        notAfterMs: now + 60_000,
      },
      {
        keyId: "pages-release-1",
        keyRole: "release-attestation",
        publicKeyB64Url: release.publicB64Url,
        status: "ACTIVE",
        notBeforeMs: now - 60_000,
        notAfterMs: now + 60_000,
      },
    ],
  });
  const attestation = await signBuildAttestation(
    {
      schemaVersion: 1,
      releaseId: RELEASE_ID,
      gitSha: RELEASE_ID,
      artifacts: { pages: manifest.artifactSha256 },
      keyId: "pages-release-1",
      issuedAtMs: now,
      expiresAtMs: now + 30_000,
    },
    release.privateB64Url,
  );
  return {
    keyring,
    attestation,
    artifactSha256: manifest.artifactSha256,
    nonce: createProbeNonceHex(),
    env: {
      PAGES_PROOF_SIGNING_KEY: probe.privateB64Url,
      PAGES_PROOF_KEY_ID: "pages-probe-1",
      PAGES_PROOF_AUTH_TOKEN: AUTH,
      PAGES_PROOF_ATTESTATION: JSON.stringify(attestation),
      PAGES_PROOF_MANIFEST: JSON.stringify(manifest),
      CF_PAGES_COMMIT_SHA: RELEASE_ID,
    },
  };
}

function request(nonce: string, env: PagesProofEnv = {}): Request {
  return new Request("https://pages.example/_proof", {
    method: "POST",
    headers: {
      authorization: `Bearer ${env.PAGES_PROOF_AUTH_TOKEN ?? AUTH}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ nonce, expectedScope: "pages-bundle" }),
  });
}

describe("Pages bundle manifest", () => {
  test("is deterministic over sorted relative paths and detects changes", () => {
    const root = mkdtempSync(join(tmpdir(), "pages-manifest-"));
    writeFileSync(join(root, "b.txt"), "b");
    writeFileSync(join(root, "a.txt"), "a");
    const first = readPagesBundleEntries(root);
    const second = readPagesBundleEntries(root);
    expect(first).toEqual(second);
    expect(first.map((entry) => entry.path)).toEqual(["a.txt", "b.txt"]);
    const manifest = buildPagesBundleManifest({
      entries: first,
      releaseId: RELEASE_ID,
      builtAtMs: 1_000,
    });
    expect(manifest.assetCount).toBe(2);
    expect(manifest.artifactSha256).toMatch(/^[a-f0-9]{64}$/);
    writeFileSync(join(root, "a.txt"), "changed");
    const changed = buildPagesBundleManifest({
      entries: readPagesBundleEntries(root),
      releaseId: RELEASE_ID,
      builtAtMs: 1_000,
    });
    expect(changed.artifactSha256).not.toBe(manifest.artifactSha256);
  });
});

test("Pages Function stays free of Node and module-scope Bun imports", () => {
  const source = readFileSync(
    new URL("../functions/_proof.ts", import.meta.url).pathname,
    "utf8",
  );
  expect(source).not.toContain("node:");
  expect(source).not.toContain("Bun.");
  expect(source).toContain("handlePagesProofRequest");
});

test("build script emits a verifiable release attestation", async () => {
  const dist = mkdtempSync(join(tmpdir(), "pages-build-"));
  writeFileSync(join(dist, "index.html"), "<!doctype html><title>desk</title>");
  const out = join(dist, "attestation.json");
  const release = keyPair();
  const result = Bun.spawnSync(
    [
      process.execPath,
      "scripts/build_pages_attestation.ts",
      "--dist",
      dist,
      "--release-id",
      RELEASE_ID,
      "--key-id",
      "pages-release-1",
      "--built-at-ms",
      "1000",
      "--out",
      out,
    ],
    {
      cwd: process.cwd(),
      env: { ...Bun.env, PAGES_RELEASE_ATTESTATION_KEY: release.privateB64Url },
    },
  );
  expect(result.exitCode).toBe(0);
  const parsed = JSON.parse(readFileSync(out, "utf8")) as {
    readonly manifest: { readonly artifactSha256: string };
    readonly attestation: BuildAttestation;
  };
  expect(parsed.manifest.artifactSha256).toMatch(/^[a-f0-9]{64}$/);
  const rerun = Bun.spawnSync(
    [
      process.execPath,
      "scripts/build_pages_attestation.ts",
      "--dist",
      dist,
      "--release-id",
      RELEASE_ID,
      "--key-id",
      "pages-release-1",
      "--built-at-ms",
      "1000",
      "--out",
      out,
    ],
    {
      cwd: process.cwd(),
      env: { ...Bun.env, PAGES_RELEASE_ATTESTATION_KEY: release.privateB64Url },
    },
  );
  expect(rerun.exitCode).toBe(0);
  const rerunParsed = JSON.parse(readFileSync(out, "utf8")) as {
    readonly manifest: { readonly artifactSha256: string };
  };
  expect(rerunParsed.manifest.artifactSha256).toBe(
    parsed.manifest.artifactSha256,
  );
  const keyring = keyringDocumentSchema.parse({
    schemaVersion: 1,
    trustRootId: "root-1",
    keys: [
      {
        keyId: "pages-release-1",
        keyRole: "release-attestation",
        publicKeyB64Url: release.publicB64Url,
        status: "ACTIVE",
        notBeforeMs: 0,
        notAfterMs: 100_000,
      },
    ],
  });
  const verified = await verifyBuildAttestation({
    attestation: parsed.attestation,
    keyring,
    nowMs: 1_000,
  });
  expect(verified.value).toBe(1);
});

describe("Pages /_proof", () => {
  test("Function round-trips POST to verifier TRUE with no-store headers", async () => {
    const f = await fixture();
    const response = await onRequest({
      request: request(f.nonce, f.env),
      env: f.env,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe(
      "no-store, no-cache, must-revalidate",
    );
    const envelope: unknown = await response.json();
    expect(
      (envelope as { readonly attestation?: { readonly releaseId?: string } })
        .attestation?.releaseId,
    ).toBe(RELEASE_ID);
    const payload = (
      envelope as {
        readonly payload?: {
          readonly surface?: string;
          readonly rowScope?: string;
          readonly activeRowCount?: number;
          readonly unresolvedGapCents?: string;
        };
      }
    ).payload;
    expect(payload?.surface).toBe("pages");
    expect(payload?.rowScope).toBe("pages-bundle");
    expect(payload?.activeRowCount).toBe(2);
    expect(payload?.unresolvedGapCents).toBe("0");
    const verified = await verifyProbeProof({
      proof: envelope,
      expectedNonceHex: f.nonce,
      keyring: f.keyring,
      attestation: f.attestation,
      replayCache: new NonceReplayCache(),
      expectedActiveSlate: true,
      nowMs: Date.now(),
    });
    expect(verified.value).toBe(1);
    expect(verified.verification.surface).toBe("pages");
    expect(verified.verification.signatureResult).toBe("VALID");
  });

  test("Pages uses its own watermark age window, not the live-tick TTL", async () => {
    const f = await fixture();
    const manifest = JSON.parse(f.env.PAGES_PROOF_MANIFEST ?? "{}") as Record<
      string,
      unknown
    >;
    const oldBuiltAtMs = Date.now() - 60 * 24 * 60 * 60 * 1000;
    const oldManifest: PagesProofEnv = {
      ...f.env,
      PAGES_PROOF_MANIFEST: JSON.stringify({
        ...manifest,
        builtAtMs: oldBuiltAtMs,
      }),
    };
    const response = await handlePagesProofRequest(
      request(f.nonce),
      oldManifest,
    );
    expect(response.status).toBe(200);
    const envelope: unknown = await response.json();
    const verified = await verifyProbeProof({
      proof: envelope,
      expectedNonceHex: f.nonce,
      keyring: f.keyring,
      attestation: f.attestation,
      replayCache: new NonceReplayCache(),
      expectedActiveSlate: true,
      nowMs: Date.now(),
    });
    expect(verified.value).toBe(1);
  });

  test("GET is 405 before signer loading", async () => {
    const f = await fixture();
    const response = await handlePagesProofRequest(
      new Request("https://pages.example/_proof"),
      f.env,
    );
    expect(response.status).toBe(405);
    expect(await response.json()).toMatchObject({
      code: "ERR_PROOF_METHOD_NOT_ALLOWED",
    });
  });

  test("tampered digest, commit drift and missing attestation are 503", async () => {
    const f = await fixture();
    const manifest = JSON.parse(f.env.PAGES_PROOF_MANIFEST ?? "{}") as Record<
      string,
      unknown
    >;
    const tampered: PagesProofEnv = {
      ...f.env,
      PAGES_PROOF_MANIFEST: JSON.stringify({
        ...manifest,
        artifactSha256: "d".repeat(64),
      }),
    };
    expect(
      await handlePagesProofRequest(request(f.nonce), tampered),
    ).toMatchObject({ status: 503 });
    const drifted: PagesProofEnv = {
      ...f.env,
      CF_PAGES_COMMIT_SHA: "e".repeat(40),
    };
    expect(
      await handlePagesProofRequest(request(f.nonce), drifted),
    ).toMatchObject({ status: 503 });
    const missing: PagesProofEnv = { ...f.env };
    delete (missing as { PAGES_PROOF_ATTESTATION?: string })
      .PAGES_PROOF_ATTESTATION;
    expect(
      await handlePagesProofRequest(request(f.nonce), missing),
    ).toMatchObject({ status: 503 });
  });

  test("wrong surface key on the pages proof is FALSE", async () => {
    const f = await fixture();
    const response = await onRequest({
      request: request(f.nonce, f.env),
      env: f.env,
    });
    const envelope: unknown = await response.json();
    const wrongKeyring = keyringDocumentSchema.parse({
      ...f.keyring,
      keys: f.keyring.keys.map((key) =>
        key.keyId === "pages-probe-1" ? { ...key, surface: "worker" } : key,
      ),
    });
    const verified = await verifyProbeProof({
      proof: envelope,
      expectedNonceHex: f.nonce,
      keyring: wrongKeyring,
      attestation: f.attestation,
      replayCache: new NonceReplayCache(),
      nowMs: Date.now(),
    });
    expect(verified.value).toBe(-1);
    expect(verified.verification.signatureResult).toBe("WRONG_SCOPE");
  });

  test("deps fail closed when the runtime commit disagrees with the manifest", async () => {
    const f = await fixture();
    const deps = createPagesProofDeps({
      ...f.env,
      CF_PAGES_COMMIT_SHA: "f".repeat(40),
    });
    expect(deps).toBeNull();
  });
});
