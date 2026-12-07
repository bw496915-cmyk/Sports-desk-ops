#!/usr/bin/env bun
/**
 * @file scripts/build_pages_attestation.ts
 * @description Build-time Pages dist digest and signed BuildAttestation.
 * The Pages Function never runs this logic; it only embeds the output.
 *
 * Usage:
 *   PAGES_RELEASE_ATTESTATION_KEY=... bun scripts/build_pages_attestation.ts \
 *     --dist dist --release-id "$CF_PAGES_COMMIT_SHA" --key-id pages-release-1 --out pages-attestation.json
 */

import { resolve } from "node:path";
import { writeFileSync } from "node:fs";

import {
  buildAttestationSchema,
  signBuildAttestation,
} from "../lib/deployment_lab/probe_proof.ts";
import {
  buildPagesBundleManifest,
  readPagesBundleEntries,
} from "../lib/deployment_lab/pages_manifest.ts";

function flag(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`${name} requires a value`);
  }
  return value;
}

function gitHead(): string {
  const result = Bun.spawnSync(["git", "rev-parse", "HEAD"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) throw new Error("could not resolve git HEAD");
  return result.stdout.toString().trim();
}

function main(argv: readonly string[]): Promise<number> {
  return (async () => {
    const dist = flag(argv, "--dist") ?? "dist";
    const releaseId =
      flag(argv, "--release-id") ?? Bun.env.CF_PAGES_COMMIT_SHA?.trim();
    const keyId = flag(argv, "--key-id") ?? "pages-release-1";
    const signingKey = Bun.env.PAGES_RELEASE_ATTESTATION_KEY?.trim();
    if (releaseId === undefined || releaseId === "") {
      throw new Error("--release-id or CF_PAGES_COMMIT_SHA is required");
    }
    if (signingKey === undefined || signingKey === "") {
      throw new Error("PAGES_RELEASE_ATTESTATION_KEY is required");
    }
    const requestedBuiltAt = Number(flag(argv, "--built-at-ms") ?? "");
    const builtAtMs =
      Number.isSafeInteger(requestedBuiltAt) && requestedBuiltAt >= 0
        ? requestedBuiltAt
        : Date.now();
    const expiresAtMs = builtAtMs + 30 * 24 * 60 * 60 * 1000;
    const out = flag(argv, "--out");
    const entries = readPagesBundleEntries(
      dist,
      out === undefined ? [] : [resolve(out)],
    );
    if (entries.length === 0) {
      throw new Error("Pages dist has no files to attest");
    }
    const manifest = buildPagesBundleManifest({
      entries,
      releaseId,
      builtAtMs,
    });
    const gitSha = /^[0-9a-f]{40}$/.test(releaseId) ? releaseId : gitHead();
    const attestation = await signBuildAttestation(
      {
        schemaVersion: 1,
        releaseId,
        gitSha,
        artifacts: { pages: manifest.artifactSha256 },
        keyId,
        issuedAtMs: builtAtMs,
        expiresAtMs,
      },
      signingKey,
    );
    const output = buildAttestationSchema.parse(attestation);
    const text = `${JSON.stringify({ manifest, attestation: output }, null, 2)}\n`;
    if (out === undefined) {
      process.stdout.write(text);
    } else {
      writeFileSync(out, text, "utf8");
    }
    return 0;
  })();
}

try {
  process.exit(await main(Bun.argv.slice(2)));
} catch (error) {
  console.error(
    `build_pages_attestation: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
}
