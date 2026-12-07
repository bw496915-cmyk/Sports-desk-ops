/**
 * @file tests/deployment_lab_producer_gate.test.ts
 * @description DeployLease, fail-closed gate, override audit and post-deploy producer tests.
 * No network, keychain, real R2 or signing secret is used.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { evaluate } from "../lib/deployment_lab/evaluate.ts";
import {
  daemonEvidence,
  deploymentManifestEvidence,
  gitEvidence,
} from "../lib/deployment_lab/evidence.ts";
import type {
  DeployLease,
  Evaluation,
} from "../lib/deployment_lab/contracts.ts";
import {
  issueDeployLease,
  verifyDeployLease,
} from "../lib/deployment_lab/deploy_lease.ts";
import {
  assertCleanGitStatus,
  enforceDeployGate,
} from "../lib/deployment_lab/deploy_gate.ts";
import {
  buildDeploymentManifest,
  persistProducedManifest,
} from "../lib/deployment_lab/deployment_producer.ts";
import { DeploymentLabFault } from "../lib/deployment_lab/errors.ts";
import {
  DEPLOYMENT_MANIFEST_KEY,
  DeploymentLabR2Store,
  OVERRIDE_MANIFEST_KEY,
} from "../lib/deployment_lab/r2_store.ts";
import {
  FIXTURE_NOW,
  baselineEvidence,
  degradedEvidence,
  staleEvidence,
  unknownEvidence,
} from "./support/deployment_lab_fixtures.ts";
import { FakeDeploymentLabR2Client } from "./support/deployment_lab_r2_fake.ts";

const NOW = new Date(FIXTURE_NOW);
const HEAD = "a".repeat(40);
const EVIDENCE_HASH = "b".repeat(64);
const SECRET = "test-lease-secret";
const tempDirs: string[] = [];

afterAll(async () => {
  await Promise.all(
    tempDirs.map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

function evaluation(rows = baselineEvidence()): Evaluation {
  return evaluate(rows, { now: NOW });
}

function leaseFor(
  target = HEAD,
  evidenceHash = EVIDENCE_HASH,
  nowMs = NOW.getTime(),
): DeployLease {
  return issueDeployLease({
    evaluation: evaluation(),
    targetGitSha: target,
    evidenceManifestHash: evidenceHash,
    secret: SECRET,
    nowMs,
    leaseId: "lease-test-1",
  });
}

function store(client = new FakeDeploymentLabR2Client()): DeploymentLabR2Store {
  return new DeploymentLabR2Store(client);
}

describe("DeployLease issuance", () => {
  test("issues only for a fully green evaluation", () => {
    const lease = leaseFor();
    expect(lease.decision).toBe("YES");
    expect(lease.targetGitSha).toBe(HEAD);
    expect(lease.expiresAtEpochMs - lease.issuedAtEpochMs).toBe(120_000);
    expect(
      verifyDeployLease({
        lease,
        secret: SECRET,
        currentHeadSha: HEAD,
        nowMs: NOW.getTime(),
      }).leaseId,
    ).toBe(lease.leaseId);
  });

  test("fails closed for degraded, stale and unknown evidence", () => {
    for (const rows of [
      degradedEvidence(),
      staleEvidence(),
      unknownEvidence(),
    ]) {
      const failure = (() => {
        try {
          issueDeployLease({
            evaluation: evaluation(rows),
            targetGitSha: HEAD,
            evidenceManifestHash: EVIDENCE_HASH,
            secret: SECRET,
            nowMs: NOW.getTime(),
          });
          return null;
        } catch (error) {
          return error;
        }
      })();
      expect(failure).toBeInstanceOf(DeploymentLabFault);
      if (failure instanceof DeploymentLabFault) {
        expect(failure.code).toBe("ERR_DEPLOY_LEASE_DECISION_NOT_YES");
      }
    }
  });

  test("fails closed when the signing secret is unset", () => {
    const failure = (() => {
      try {
        issueDeployLease({
          evaluation: evaluation(),
          targetGitSha: HEAD,
          evidenceManifestHash: EVIDENCE_HASH,
          secret: "",
          nowMs: NOW.getTime(),
        });
        return null;
      } catch (error) {
        return error;
      }
    })();
    expect(failure).toBeInstanceOf(DeploymentLabFault);
    if (failure instanceof DeploymentLabFault) {
      expect(failure.code).toBe("ERR_DEPLOY_LEASE_SECRET_MISSING");
      expect(failure.message).not.toContain(SECRET);
    }
  });

  test("never serializes the signing secret", () => {
    expect(JSON.stringify(leaseFor())).not.toContain(SECRET);
  });
});

describe("DeployLease verification", () => {
  test("rejects expired, tampered, target-mismatched and missing leases", () => {
    const lease = leaseFor();
    expect(() =>
      verifyDeployLease({
        lease,
        secret: SECRET,
        currentHeadSha: HEAD,
        nowMs: lease.expiresAtEpochMs,
      }),
    ).toThrow("ERR_DEPLOY_LEASE_EXPIRED");
    expect(() =>
      verifyDeployLease({
        lease: { ...lease, hmacSha256: "0".repeat(64) },
        secret: SECRET,
        currentHeadSha: HEAD,
        nowMs: NOW.getTime(),
      }),
    ).toThrow("ERR_DEPLOY_LEASE_HMAC_INVALID");
    expect(() =>
      verifyDeployLease({
        lease,
        secret: SECRET,
        currentHeadSha: "c".repeat(40),
        nowMs: NOW.getTime(),
      }),
    ).toThrow("ERR_DEPLOY_LEASE_TARGET_MISMATCH");
  });

  test("verification failures never echo the signing secret", () => {
    const lease = leaseFor();
    const failure = (() => {
      try {
        verifyDeployLease({
          lease: { ...lease, hmacSha256: "0".repeat(64) },
          secret: SECRET,
          currentHeadSha: HEAD,
          nowMs: NOW.getTime(),
        });
        return null;
      } catch (error) {
        return error;
      }
    })();
    expect(failure).toBeInstanceOf(DeploymentLabFault);
    expect(JSON.stringify(failure)).not.toContain(SECRET);
    if (failure instanceof Error) {
      expect(failure.message).not.toContain(SECRET);
      expect(String(failure.cause)).not.toContain(SECRET);
    }
  });

  test("R2 lease round-trips and gate accepts it", async () => {
    const r2 = store();
    const lease = leaseFor();
    await r2.persistLease(lease);
    expect((await r2.loadLease(lease.leaseId))?.leaseId).toBe(lease.leaseId);
    const result = await enforceDeployGate({
      store: r2,
      secret: SECRET,
      currentHeadSha: HEAD,
      actor: "test",
      nowMs: NOW.getTime(),
    });
    expect(result.mode).toBe("lease");
  });

  test("gate fails closed without a lease", async () => {
    await expect(
      enforceDeployGate({
        store: store(),
        secret: SECRET,
        currentHeadSha: HEAD,
        actor: "test",
        nowMs: NOW.getTime(),
      }),
    ).rejects.toThrow("ERR_DEPLOY_LEASE_REQUIRED");
  });
});

describe("clean-tree gate", () => {
  test("rejects dirty porcelain output and accepts a clean tree", () => {
    expect(() => assertCleanGitStatus("")).not.toThrow();
    expect(() => assertCleanGitStatus(" M bin/dx\n")).toThrow(
      "ERR_DEPLOY_DIRTY_TREE",
    );
    expect(() => assertCleanGitStatus("?? scratch/file.json\n")).toThrow(
      "ERR_DEPLOY_DIRTY_TREE",
    );
  });
});

describe("override audit", () => {
  test("rejects empty override reason", async () => {
    await expect(
      enforceDeployGate({
        store: store(),
        secret: "",
        currentHeadSha: HEAD,
        actor: "test",
        overrideReason: "   ",
        nowMs: NOW.getTime(),
      }),
    ).rejects.toThrow("ERR_DEPLOY_OVERRIDE_REASON_REQUIRED");
  });

  test("writes an immutable override record with actor", async () => {
    const client = new FakeDeploymentLabR2Client();
    const r2 = store(client);
    let notified = "";
    const result = await enforceDeployGate({
      store: r2,
      secret: "",
      currentHeadSha: HEAD,
      actor: "operator-test",
      overrideReason: "OPS-123",
      nowMs: NOW.getTime(),
      overrideNotifier: async ({ overrideId, record }) => {
        notified = `${overrideId}:${record.reason}`;
        return { ok: true };
      },
    });
    expect(result.mode).toBe("override");
    expect(result.mode === "override" ? result.overrideId : "").toBeTruthy();
    expect(notified).toContain("OPS-123");
    expect(client.objects.has(OVERRIDE_MANIFEST_KEY)).toBe(true);
    const manifest = JSON.parse(
      new TextDecoder().decode(client.objects.get(OVERRIDE_MANIFEST_KEY)?.body),
    ) as { rows?: unknown[] };
    expect(manifest.rows?.length).toBe(1);
    const row = manifest.rows?.[0] as { key?: string } | undefined;
    expect(row?.key).toBeTruthy();
    if (row?.key !== undefined) {
      const recordText = new TextDecoder().decode(
        client.objects.get(row.key)?.body,
      );
      expect(recordText).toContain("operator-test");
      expect(recordText).toContain("OPS-123");
    }
  });

  test("a Telegram failure does not abort an already-audited override", async () => {
    const client = new FakeDeploymentLabR2Client();
    const result = await enforceDeployGate({
      store: store(client),
      secret: "",
      currentHeadSha: HEAD,
      actor: "operator-test",
      overrideReason: "OPS-456",
      nowMs: NOW.getTime(),
      overrideNotifier: async () => ({
        ok: false,
        code: "ERR_TELEGRAM_TIMEOUT",
      }),
    });
    expect(result.mode).toBe("override");
    if (result.mode === "override") {
      expect(result.alertError?.code).toBe("ERR_TELEGRAM_TIMEOUT");
    }
    expect(client.objects.has(OVERRIDE_MANIFEST_KEY)).toBe(true);
  });

  test("fails closed when the override audit write fails", async () => {
    class FailingClient extends FakeDeploymentLabR2Client {
      override async writeWithMetadata(): Promise<number> {
        throw new Error("R2 audit unavailable");
      }
    }
    await expect(
      enforceDeployGate({
        store: store(new FailingClient()),
        secret: "",
        currentHeadSha: HEAD,
        actor: "operator-test",
        overrideReason: "OPS-123",
        nowMs: NOW.getTime(),
      }),
    ).rejects.toThrow("ERR_DEPLOY_OVERRIDE_AUDIT_FAILED");
  });
});

describe("control-plane wiring", () => {
  test("dx deploy isolates R2 and Pages tokens and checks clean tree", async () => {
    const dx = await Bun.file("bin/dx").text();
    expect(dx).toContain(
      'env -u CLOUDFLARE_API_TOKEN bun "$REPO_ROOT/scripts/deploy/deploy_lease_gate.ts"',
    );
    expect(dx).toContain(
      'env -u CLOUDFLARE_R2_API_TOKEN "$REPO_ROOT/bin/wrangler" pages deploy',
    );
    expect(dx).toContain(
      'env -u CLOUDFLARE_API_TOKEN bun "$REPO_ROOT/scripts/deploy/deployment_manifest_producer.ts"',
    );
    expect(dx).toContain('deploy_lease_gate.ts" --check-clean-only');
  });

  test("reader and producer are anchored to the same manifest key", async () => {
    expect(DEPLOYMENT_MANIFEST_KEY).toBe("manifests/deployment-lab/latest");
    const producer = await Bun.file(
      "scripts/deploy/deployment_manifest_producer.ts",
    ).text();
    expect(producer).toContain("persistProducedManifest");
  });
});

describe("post-deploy producer", () => {
  test("emits pages surface provenance and persists through CAS", async () => {
    const dir = await mkdtemp(join(tmpdir(), "deployment-producer-"));
    tempDirs.push(dir);
    await writeFile(join(dir, "index.html"), "<html>ok</html>", "utf8");
    const manifest = await buildDeploymentManifest({
      source: "dx-deploy",
      gitSha: HEAD,
      distDir: dir,
      pagesDeploymentId: "pages-deployment-1",
      nowMs: NOW.getTime(),
    });
    expect(manifest.surfaces?.map((row) => row.surface)).toEqual(["pages"]);
    expect(manifest.surfaces?.[0]?.platformDeploymentId).toBe(
      "pages-deployment-1",
    );
    const r2 = store();
    await persistProducedManifest(r2, manifest);
    expect((await r2.readDeploymentManifest())?.gitSha).toBe(HEAD);
    const evidenceRow = deploymentManifestEvidence(
      manifest,
      FIXTURE_NOW,
      FIXTURE_NOW,
    );
    const rows = baselineEvidence().filter(
      (row) =>
        row.id !== "deployment-manifest" &&
        row.id !== "daemon-health" &&
        row.id !== "git-tip",
    );
    const daemon = daemonEvidence(
      {
        status: "ok",
        operationalStatus: "ok",
        dataStatus: "live",
        degradedReasons: [],
        checks: { pipelines: { r2Fresh: 4, r2Total: 4 } },
        version: { gitSha: HEAD },
      },
      200,
      FIXTURE_NOW,
      FIXTURE_NOW,
    );
    const git = gitEvidence(HEAD, FIXTURE_NOW, FIXTURE_NOW);
    const evaluationWithManifest = evaluate(
      [...rows, daemon, git, evidenceRow],
      { now: NOW },
    );
    expect(
      evaluationWithManifest.decisions.find((row) => row.id === "build_matches")
        ?.answer,
    ).toBe("YES");
  });

  test("a stale ETag fails the producer CAS with no rebase", async () => {
    const dir = await mkdtemp(join(tmpdir(), "deployment-producer-cas-"));
    tempDirs.push(dir);
    await writeFile(join(dir, "index.html"), "<html>ok</html>", "utf8");
    const manifest = await buildDeploymentManifest({
      source: "dx-ship",
      gitSha: HEAD,
      distDir: dir,
      pagesDeploymentId: "pages-deployment-2",
      nowMs: NOW.getTime(),
    });
    const r2 = store();
    const first = await persistProducedManifest(r2, manifest);
    await persistProducedManifest(r2, manifest);
    const failure = await persistProducedManifest(
      r2,
      manifest,
      first.etag,
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(DeploymentLabFault);
    if (failure instanceof DeploymentLabFault) {
      expect(failure.code).toBe("ERR_DEPLOY_MANIFEST_WRITE_FAILED");
    }
  });
});
