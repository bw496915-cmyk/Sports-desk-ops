/**
 * @file tests/deployment_lab_r2_live.test.ts
 * @description Gated real-R2 CAS smoke. Runs only with SPORTSDESK_LIVE_INGEST=1.
 * Scratch key: smoke/deployment-lab/<runId>/manifest.json; deleted in finally.
 */

import { describe, expect, test } from "bun:test";

import { stableStringify } from "../lib/deployment_lab/evidence.ts";
import { writeCasManifest } from "../lib/deployment_lab/r2_store.ts";
import { createScopedR2S3Client } from "../lib/r2_manifest_cas.ts";
import { R2PreconditionFailedError } from "../lib/r2_s3_client.ts";
import { DEPLOYMENT_LAB_THRESHOLDS } from "../lib/deployment_lab/thresholds.ts";

const LIVE = Bun.env.SPORTSDESK_LIVE_INGEST === "1";
const liveTest = LIVE ? test : test.skip;

function assertLiveEnv(
  env: Readonly<Record<string, string | undefined>> = Bun.env,
): void {
  if (!env.CLOUDFLARE_R2_API_TOKEN) {
    throw new Error("ERR_CF_R2_CREDENTIALS_MISSING: CLOUDFLARE_R2_API_TOKEN");
  }
  if (env.CLOUDFLARE_R2_API_TOKEN && env.CLOUDFLARE_API_TOKEN) {
    throw new Error(
      "ERR_CF_TOKEN_BLEED_10000: R2 and Pages tokens are both set",
    );
  }
}

test("compiled live-smoke timeout is configured", () => {
  expect(DEPLOYMENT_LAB_THRESHOLDS.r2SmokeTimeoutMs).toBeGreaterThan(0);
});

test("live smoke token guard rejects missing and dual-token env", () => {
  expect(() => assertLiveEnv({})).toThrow("ERR_CF_R2_CREDENTIALS_MISSING");
  expect(() =>
    assertLiveEnv({
      CLOUDFLARE_R2_API_TOKEN: "r2",
      CLOUDFLARE_API_TOKEN: "pages",
    }),
  ).toThrow("ERR_CF_TOKEN_BLEED_10000");
});

describe("live R2 CAS smoke", () => {
  liveTest(
    "create, If-Match advance, stale 412 and idempotent reconciliation",
    async () => {
      assertLiveEnv();
      const client = createScopedR2S3Client();
      const key = `smoke/deployment-lab/${crypto.randomUUID()}/manifest.json`;
      const firstBody = stableStringify({ schemaVersion: 1, value: "first" });
      const secondBody = stableStringify({ schemaVersion: 1, value: "second" });
      const thirdBody = stableStringify({ schemaVersion: 1, value: "third" });
      const fourthBody = stableStringify({ schemaVersion: 1, value: "fourth" });
      try {
        const created = await writeCasManifest(client, key, firstBody, null);
        expect(created.idempotent).toBe(false);
        expect(created.etag).toBeTruthy();

        let duplicate: unknown;
        try {
          await client.writeWithMetadata(key, firstBody, { ifNoneMatch: "*" });
        } catch (error) {
          duplicate = error;
        }
        expect(duplicate).toBeInstanceOf(R2PreconditionFailedError);

        const firstEtag = created.etag;
        if (firstEtag === null) throw new Error("missing first etag");
        await client.writeWithMetadata(key, secondBody, {
          ifMatch: firstEtag,
        });
        const secondEtag = await client.headEtag(key);
        expect(secondEtag).toBeTruthy();
        expect(secondEtag).not.toBe(firstEtag);

        let stale: unknown;
        try {
          await client.writeWithMetadata(key, thirdBody, {
            ifMatch: firstEtag,
          });
        } catch (error) {
          stale = error;
        }
        expect(stale).toBeInstanceOf(R2PreconditionFailedError);

        if (secondEtag === null) throw new Error("missing second etag");
        await writeCasManifest(client, key, thirdBody, secondEtag);

        const idempotent = await writeCasManifest(
          client,
          key,
          thirdBody,
          firstEtag,
        );
        expect(idempotent.idempotent).toBe(true);

        let conflict: unknown;
        try {
          await writeCasManifest(client, key, fourthBody, firstEtag);
        } catch (error) {
          conflict = error;
        }
        expect(conflict).toBeInstanceOf(Error);
        if (conflict instanceof Error) {
          expect(conflict.message).toContain("ERR_R2_MANIFEST_CAS_REJECTED");
        }
      } finally {
        await client.delete(key).catch(() => undefined);
      }
    },
  );
});
