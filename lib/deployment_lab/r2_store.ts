/**
 * @file lib/deployment_lab/r2_store.ts
 * @description Content-addressed R2 persistence for live evidence, replay state, audit rows
 * and the deployment manifest. Manifests use the repository's promoted generation + strict
 * `If-None-Match: *` / `If-Match` CAS path: HTTP 412 fails with zero rebases.
 */

import { z } from "zod";

import {
  deployLeaseSchema,
  deploymentManifestSchema,
  evaluationStateSchema,
  rawEvidenceSchema,
  type DeployLease,
  type DeploymentManifest,
  type EvaluationState,
  type RawEvidence,
} from "./contracts.ts";
import {
  SENSITIVE_HEADER_NAMES,
  SENSITIVE_QUERY_NAMES,
  sha256Hex,
  stableStringify,
  verifyEvidence,
} from "./evidence.ts";
import {
  createScopedR2S3Client,
  normalizeStrongETag,
  promoteCanonicalManifestWithCas,
  R2_BUCKET,
  type CasR2ClientLike,
} from "../r2_manifest_cas.ts";
import { R2PreconditionFailedError } from "../r2_s3_client.ts";
import { WallClock } from "./wall_clock.ts";

export const DEPLOYMENT_LAB_PREFIX = "deployment-lab" as const;
export const EVIDENCE_MANIFEST_KEY =
  `manifests/deployment-lab-evidence/latest` as const;
export const STATE_MANIFEST_KEY =
  `manifests/deployment-lab-state/latest` as const;
export const AUDIT_MANIFEST_KEY =
  `manifests/deployment-lab-audit/latest` as const;
export const DEPLOYMENT_MANIFEST_KEY =
  `manifests/deployment-lab/latest` as const;
export const LEASE_MANIFEST_KEY =
  `manifests/deployment-lab-lease/latest` as const;
export const OVERRIDE_MANIFEST_KEY =
  `manifests/deployment-lab-override/latest` as const;

const evidenceRefSchema = z
  .object({
    id: z.string().min(1),
    source: z.string().min(1),
    subject: z.string().min(1),
    observedAt: z.string().min(1),
    contentHash: z.string().regex(/^[a-f0-9]{64}$/),
    objectHash: z.string().regex(/^[a-f0-9]{64}$/),
    key: z.string().min(1),
  })
  .strict();

const evidenceManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    kind: z.literal("evidence"),
    recordedAt: z.string().min(1),
    generationU32: z.number().int().positive(),
    previousEtag: z.string().nullable(),
    r2GenerationKey: z.string().min(1),
    rows: z.array(evidenceRefSchema),
  })
  .strict();

export type EvidenceManifest = z.infer<typeof evidenceManifestSchema>;

const stateRefSchema = z
  .object({
    stateHash: z.string().regex(/^[a-f0-9]{64}$/),
    key: z.string().min(1),
  })
  .strict();

const stateManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    kind: z.literal("state"),
    updatedAt: z.string().min(1),
    generationU32: z.number().int().positive(),
    previousEtag: z.string().nullable(),
    r2GenerationKey: z.string().min(1),
    state: stateRefSchema,
  })
  .strict();

export type StateManifest = z.infer<typeof stateManifestSchema>;

const auditRefSchema = z
  .object({
    evaluationHash: z.string().regex(/^[a-f0-9]{64}$/),
    objectHash: z.string().regex(/^[a-f0-9]{64}$/),
    key: z.string().min(1),
    appendedAt: z.string().min(1),
  })
  .strict();

const auditManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    kind: z.literal("audit"),
    updatedAt: z.string().min(1),
    generationU32: z.number().int().positive(),
    previousEtag: z.string().nullable(),
    r2GenerationKey: z.string().min(1),
    rows: z.array(auditRefSchema),
  })
  .strict();

export type AuditManifest = z.infer<typeof auditManifestSchema>;

const leaseRefSchema = z
  .object({
    leaseId: z.string().min(1),
    objectHash: z.string().regex(/^[a-f0-9]{64}$/),
    key: z.string().min(1),
    targetGitSha: z.string().min(1),
    issuedAtEpochMs: z.number().int().positive(),
    expiresAtEpochMs: z.number().int().positive(),
  })
  .strict();

const leaseManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    kind: z.literal("lease"),
    updatedAt: z.string().min(1),
    generationU32: z.number().int().positive(),
    previousEtag: z.string().nullable(),
    r2GenerationKey: z.string().min(1),
    rows: z.array(leaseRefSchema),
  })
  .strict();

export type LeaseManifest = z.infer<typeof leaseManifestSchema>;

const overrideRefSchema = z
  .object({
    overrideId: z.string().min(1),
    objectHash: z.string().regex(/^[a-f0-9]{64}$/),
    key: z.string().min(1),
    targetGitSha: z.string().min(1),
    overriddenAtEpochMs: z.number().int().positive(),
  })
  .strict();

const overrideManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    kind: z.literal("override"),
    updatedAt: z.string().min(1),
    generationU32: z.number().int().positive(),
    previousEtag: z.string().nullable(),
    r2GenerationKey: z.string().min(1),
    rows: z.array(overrideRefSchema),
  })
  .strict();

export type OverrideManifest = z.infer<typeof overrideManifestSchema>;

interface ManifestRead<T> {
  readonly payload: T;
  readonly etag: string;
  readonly generationU32: number;
  readonly r2GenerationKey: string;
}

interface PromotionResult {
  readonly etag: string | null;
  readonly generationU32: number;
  readonly r2GenerationKey: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function objectKey(
  kind: "evidence" | "state" | "audit" | "lease" | "override",
  hash: string,
): string {
  return `${DEPLOYMENT_LAB_PREFIX}/${kind}/${hash}.json`;
}

function assertContentKey(
  key: string,
  kind: "evidence" | "state" | "audit" | "lease" | "override",
): void {
  const prefix = `${DEPLOYMENT_LAB_PREFIX}/${kind}/`;
  if (!key.startsWith(prefix) || !key.endsWith(".json")) {
    throw new Error(`ERR_DEPLOYMENT_LAB_INVALID_KEY: ${key}`);
  }
}

export class DeploymentLabR2Store {
  constructor(private readonly client: CasR2ClientLike) {}

  static fromEnv(
    env: Readonly<Record<string, string | undefined>> = Bun.env,
  ): DeploymentLabR2Store {
    // Lock the bucket named by the runbook; an ambient R2_BUCKET_NAME cannot redirect writes.
    const client = createScopedR2S3Client({
      ...env,
      R2_BUCKET_NAME: R2_BUCKET,
    });
    return new DeploymentLabR2Store(client);
  }

  private async readManifest<T>(
    key: string,
    schema: z.ZodType<T>,
  ): Promise<ManifestRead<T> | null> {
    const etag = normalizeStrongETag(await this.client.headEtag(key));
    if (etag === null) return null;
    const text = await this.client.file(key).text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new Error(`ERR_DEPLOYMENT_LAB_MANIFEST_JSON: ${key}`, {
        cause: error,
      });
    }
    const payload = schema.parse(parsed);
    if (!isRecord(payload)) {
      throw new Error(`ERR_DEPLOYMENT_LAB_MANIFEST_SHAPE: ${key}`);
    }
    const record = payload;
    return {
      payload,
      etag,
      generationU32:
        typeof record["generationU32"] === "number"
          ? record["generationU32"]
          : 1,
      r2GenerationKey:
        typeof record["r2GenerationKey"] === "string"
          ? record["r2GenerationKey"]
          : "",
    };
  }

  private async putContent(
    kind: "evidence" | "state" | "audit" | "lease" | "override",
    body: string,
  ): Promise<{ readonly key: string; readonly hash: string }> {
    const hash = sha256Hex(body);
    const key = objectKey(kind, hash);
    if (normalizeStrongETag(await this.client.headEtag(key)) !== null) {
      return { key, hash };
    }
    try {
      await this.client.writeWithMetadata(key, body, {
        type: "application/json",
        ifNoneMatch: "*",
      });
    } catch (error) {
      // Another writer may have created the content-addressed object first. Same hash,
      // same bytes: that is the intended immutable identity, not a manifest rebase.
      if (!(error instanceof R2PreconditionFailedError)) throw error;
    }
    return { key, hash };
  }

  private async promote(
    sinkId: string,
    manifestKey: string,
    payload: Readonly<Record<string, unknown>>,
    current: ManifestRead<unknown> | null,
    expectedEtag?: string | null,
  ): Promise<PromotionResult> {
    const generationU32 = Math.max(1, (current?.generationU32 ?? 0) + 1);
    const previousEtag =
      expectedEtag === undefined
        ? (current?.etag ?? null)
        : normalizeStrongETag(expectedEtag);
    const base = {
      ...payload,
      generationU32,
      previousEtag,
    };
    const merkleRootSha256 = sha256Hex(stableStringify(base));
    const r2GenerationKey = `generations/${sinkId}/gen-${generationU32}-${merkleRootSha256.slice(0, 16)}`;
    const manifest = { ...base, r2GenerationKey };
    const result = await promoteCanonicalManifestWithCas({
      client: this.client,
      sinkId,
      manifestKey,
      prevETag: previousEtag,
      nextGenerationU32: generationU32,
      merkleRootSha256,
      manifest,
      unresolvedGapCents: "0",
    });
    return {
      etag: result.newETag,
      generationU32,
      r2GenerationKey,
    };
  }

  private assertNoUnredactedSecrets(row: RawEvidence): void {
    const payload = isRecord(row.payload) ? row.payload : {};
    const headers = isRecord(payload["headers"]) ? payload["headers"] : {};
    for (const key of Object.keys(headers)) {
      if (SENSITIVE_HEADER_NAMES.has(key.toLowerCase())) {
        throw new Error(`ERR_DEPLOYMENT_LAB_SECRET_IN_EVIDENCE: ${row.id}`);
      }
    }
    const url = typeof payload["url"] === "string" ? payload["url"] : "";
    try {
      const parsed = new URL(url);
      for (const key of parsed.searchParams.keys()) {
        if (SENSITIVE_QUERY_NAMES.test(key)) {
          throw new Error(`ERR_DEPLOYMENT_LAB_SECRET_IN_EVIDENCE: ${row.id}`);
        }
      }
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.startsWith("ERR_DEPLOYMENT_LAB_")
      ) {
        throw error;
      }
    }
  }

  async recordEvidence(evidence: readonly RawEvidence[]): Promise<{
    readonly manifestKey: string;
    readonly etag: string | null;
    readonly generationU32: number;
    readonly r2GenerationKey: string;
    readonly rows: number;
  }> {
    if (evidence.length === 0)
      throw new Error("ERR_DEPLOYMENT_LAB_NO_EVIDENCE");
    for (const row of evidence) {
      verifyEvidence(row);
      this.assertNoUnredactedSecrets(row);
    }
    const refs = [];
    for (const row of evidence) {
      const body = JSON.stringify(row);
      const content = await this.putContent("evidence", body);
      refs.push({
        id: row.id,
        source: row.source,
        subject: row.subject,
        observedAt: row.observedAt,
        contentHash: row.contentHash,
        objectHash: content.hash,
        key: content.key,
      });
    }
    const current = await this.readManifest(
      EVIDENCE_MANIFEST_KEY,
      evidenceManifestSchema,
    );
    const result = await this.promote(
      "deployment-lab-evidence",
      EVIDENCE_MANIFEST_KEY,
      {
        schemaVersion: 1,
        kind: "evidence",
        recordedAt: new Date().toISOString(),
        rows: refs,
      },
      current,
    );
    return {
      manifestKey: EVIDENCE_MANIFEST_KEY,
      etag: result.etag,
      generationU32: result.generationU32,
      r2GenerationKey: result.r2GenerationKey,
      rows: refs.length,
    };
  }

  async loadEvidence(manifestKey: string = EVIDENCE_MANIFEST_KEY): Promise<{
    readonly rows: readonly RawEvidence[];
    readonly manifest: EvidenceManifest;
    readonly etag: string;
  }> {
    const read = await this.readManifest(manifestKey, evidenceManifestSchema);
    if (read === null)
      throw new Error(`ERR_DEPLOYMENT_LAB_EVIDENCE_MISSING: ${manifestKey}`);
    const rows: RawEvidence[] = [];
    for (const ref of read.payload.rows) {
      assertContentKey(ref.key, "evidence");
      const text = await this.client.file(ref.key).text();
      const parsed: unknown = JSON.parse(text);
      const row = rawEvidenceSchema.parse(parsed);
      verifyEvidence(row);
      if (row.contentHash !== ref.contentHash) {
        throw new Error(`ERR_DEPLOYMENT_LAB_EVIDENCE_HASH: ${ref.id}`);
      }
      rows.push(row);
    }
    return { rows, manifest: read.payload, etag: read.etag };
  }

  async loadState(): Promise<{
    readonly state: EvaluationState;
    readonly etag: string;
    readonly manifest: StateManifest;
  } | null> {
    const read = await this.readManifest(
      STATE_MANIFEST_KEY,
      stateManifestSchema,
    );
    if (read === null) return null;
    assertContentKey(read.payload.state.key, "state");
    const text = await this.client.file(read.payload.state.key).text();
    if (sha256Hex(text) !== read.payload.state.stateHash) {
      throw new Error("ERR_DEPLOYMENT_LAB_STATE_HASH");
    }
    return {
      state: evaluationStateSchema.parse(JSON.parse(text)),
      etag: read.etag,
      manifest: read.payload,
    };
  }

  async persistState(
    state: EvaluationState,
    expectedEtag?: string | null,
  ): Promise<PromotionResult & { readonly manifestKey: string }> {
    const body = JSON.stringify(state);
    const content = await this.putContent("state", body);
    const current = await this.readManifest(
      STATE_MANIFEST_KEY,
      stateManifestSchema,
    );
    const result = await this.promote(
      "deployment-lab-state",
      STATE_MANIFEST_KEY,
      {
        schemaVersion: 1,
        kind: "state",
        updatedAt: state.updatedAt,
        state: { stateHash: content.hash, key: content.key },
      },
      current,
      expectedEtag,
    );
    return { ...result, manifestKey: STATE_MANIFEST_KEY };
  }

  async appendAudit(
    row: unknown,
    evaluationHash: string,
  ): Promise<{
    readonly manifestKey: string;
    readonly etag: string | null;
    readonly generationU32: number;
    readonly r2GenerationKey: string;
  }> {
    const appendedAt = new Date().toISOString();
    const body = stableStringify({ schemaVersion: 1, appendedAt, row });
    const content = await this.putContent("audit", body);
    const current = await this.readManifest(
      AUDIT_MANIFEST_KEY,
      auditManifestSchema,
    );
    const priorRows = current?.payload.rows ?? [];
    const result = await this.promote(
      "deployment-lab-audit",
      AUDIT_MANIFEST_KEY,
      {
        schemaVersion: 1,
        kind: "audit",
        updatedAt: appendedAt,
        rows: [
          ...priorRows,
          {
            evaluationHash,
            objectHash: content.hash,
            key: content.key,
            appendedAt,
          },
        ],
      },
      current,
    );
    return {
      manifestKey: AUDIT_MANIFEST_KEY,
      etag: result.etag,
      generationU32: result.generationU32,
      r2GenerationKey: result.r2GenerationKey,
    };
  }

  async persistLease(lease: DeployLease): Promise<{
    readonly manifestKey: string;
    readonly etag: string | null;
    readonly generationU32: number;
    readonly r2GenerationKey: string;
  }> {
    const parsed = deployLeaseSchema.parse(lease);
    const body = JSON.stringify(parsed);
    const content = await this.putContent("lease", body);
    const current = await this.readManifest(
      LEASE_MANIFEST_KEY,
      leaseManifestSchema,
    );
    const prior = current?.payload.rows ?? [];
    const result = await this.promote(
      "deployment-lab-lease",
      LEASE_MANIFEST_KEY,
      {
        schemaVersion: 1,
        kind: "lease",
        updatedAt: new Date(parsed.issuedAtEpochMs).toISOString(),
        rows: [
          ...prior.filter((row) => row.leaseId !== parsed.leaseId),
          {
            leaseId: parsed.leaseId,
            objectHash: content.hash,
            key: content.key,
            targetGitSha: parsed.targetGitSha,
            issuedAtEpochMs: parsed.issuedAtEpochMs,
            expiresAtEpochMs: parsed.expiresAtEpochMs,
          },
        ].slice(-32),
      },
      current,
    );
    return { ...result, manifestKey: LEASE_MANIFEST_KEY };
  }

  async loadLease(leaseId?: string): Promise<DeployLease | null> {
    const read = await this.readManifest(
      LEASE_MANIFEST_KEY,
      leaseManifestSchema,
    );
    if (read === null) return null;
    const row =
      leaseId === undefined
        ? read.payload.rows.at(-1)
        : read.payload.rows.find((candidate) => candidate.leaseId === leaseId);
    if (row === undefined) return null;
    assertContentKey(row.key, "lease");
    const text = await this.client.file(row.key).text();
    if (sha256Hex(text) !== row.objectHash) {
      throw new Error("ERR_DEPLOYMENT_LAB_LEASE_HASH");
    }
    return deployLeaseSchema.parse(JSON.parse(text));
  }

  async appendOverride(record: unknown): Promise<{
    readonly manifestKey: string;
    readonly etag: string | null;
    readonly generationU32: number;
    readonly r2GenerationKey: string;
  }> {
    const overrideId = crypto.randomUUID();
    const overriddenAtEpochMs =
      isRecord(record) && typeof record["overriddenAtEpochMs"] === "number"
        ? record["overriddenAtEpochMs"]
        : WallClock.nowMs();
    const targetGitSha =
      isRecord(record) && typeof record["targetGitSha"] === "string"
        ? record["targetGitSha"]
        : "unknown";
    const body = stableStringify({
      schemaVersion: 1,
      overrideId,
      overriddenAtEpochMs,
      record,
    });
    const content = await this.putContent("override", body);
    const current = await this.readManifest(
      OVERRIDE_MANIFEST_KEY,
      overrideManifestSchema,
    );
    const prior = current?.payload.rows ?? [];
    const result = await this.promote(
      "deployment-lab-override",
      OVERRIDE_MANIFEST_KEY,
      {
        schemaVersion: 1,
        kind: "override",
        updatedAt: new Date(overriddenAtEpochMs).toISOString(),
        rows: [
          ...prior,
          {
            overrideId,
            objectHash: content.hash,
            key: content.key,
            targetGitSha,
            overriddenAtEpochMs,
          },
        ].slice(-64),
      },
      current,
    );
    return { ...result, manifestKey: OVERRIDE_MANIFEST_KEY };
  }

  async persistDeploymentManifest(
    manifest: DeploymentManifest,
    expectedEtag?: string | null,
  ): Promise<{
    readonly manifestKey: string;
    readonly etag: string | null;
    readonly generationU32: number;
    readonly r2GenerationKey: string;
  }> {
    const parsed = deploymentManifestSchema.parse(manifest);
    const current = await this.readManifest(
      DEPLOYMENT_MANIFEST_KEY,
      deploymentManifestSchema,
    );
    const result = await this.promote(
      "deployment-lab-deployment",
      DEPLOYMENT_MANIFEST_KEY,
      {
        schemaVersion: parsed.schemaVersion,
        gitSha: parsed.gitSha,
        artifactHash: parsed.artifactHash,
        source: parsed.source,
        deployedAt: parsed.deployedAt,
        surfaces: parsed.surfaces ?? [],
      },
      current,
      expectedEtag,
    );
    return { ...result, manifestKey: DEPLOYMENT_MANIFEST_KEY };
  }

  async readDeploymentManifest(): Promise<DeploymentManifest | null> {
    const read = await this.readManifest(
      DEPLOYMENT_MANIFEST_KEY,
      deploymentManifestSchema,
    );
    return read?.payload ?? null;
  }
}
