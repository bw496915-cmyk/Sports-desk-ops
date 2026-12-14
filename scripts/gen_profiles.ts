#!/usr/bin/env bun
/**
 * @file scripts/gen_profiles.ts
 * @description Compile the domain-partitioned profile TOMLs into the CSR-sliced SoA
 * module the hot path reads.
 *
 *   bun run profiles:gen            # write src/lib/profiles.generated.ts
 *   bun run profiles:check          # compare; exit 1 on drift
 *
 * The domain is the FILE. A row carrying `domain` is rejected, and `domain = "BOTH"`
 * in particular fails with ERR_PROFILE_DOMAIN_BOTH; a channel outside the file's
 * domain allowlist fails with ERR_PROFILE_DOMAIN_LEAK.
 *
 * The domains, their source paths and the channel vocabulary come from the brand
 * layer (`lib/gen_profiles/brands/<brand>.ts`); this script is brand-generic glue.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  SPORTSDESK_PROFILE_DOMAINS,
  SPORTSDESK_PROFILE_VOCABULARY,
} from "../lib/gen_profiles/brands/sportsdesk.ts";
import {
  PROFILES_GENERATED_PATH,
  renderProfilesModule,
} from "../lib/gen_profiles/emit.ts";
import { createProfileDomainRegistry } from "../lib/gen_profiles/registry.ts";
import {
  ProfileBuildError,
  compileProfileDocs,
  parseDomainDoc,
} from "../lib/gen_profiles/schema.ts";

const root = resolve(import.meta.dir, "..");
const check = Bun.argv.includes("--check");

const registry = createProfileDomainRegistry(SPORTSDESK_PROFILE_DOMAINS);

let compiled;
try {
  const docs = registry.specs.map((spec) =>
    parseDomainDoc(
      spec,
      readFileSync(resolve(root, spec.sourceFile), "utf8"),
      SPORTSDESK_PROFILE_VOCABULARY,
    ),
  );
  compiled = compileProfileDocs(docs, SPORTSDESK_PROFILE_VOCABULARY);
} catch (error) {
  if (error instanceof ProfileBuildError) {
    console.error(`profiles:gen: ${error.code}: ${error.message}`);
    process.exit(1);
  }
  throw error;
}

const text = renderProfilesModule(
  compiled,
  registry,
  SPORTSDESK_PROFILE_VOCABULARY,
);
const target = resolve(root, PROFILES_GENERATED_PATH);

if (check) {
  let current = "";
  try {
    current = readFileSync(target, "utf8");
  } catch {
    console.error(
      `profiles:check: ${PROFILES_GENERATED_PATH} is missing; run bun run profiles:gen`,
    );
    process.exit(1);
  }
  if (current !== text) {
    console.error(
      `profiles:check: ${PROFILES_GENERATED_PATH} is stale; run bun run profiles:gen and commit the result`,
    );
    process.exit(1);
  }
  console.log(
    `profiles:check: ok — ${compiled.profiles.length} profile(s) across ${registry.specs.length} domains`,
  );
  process.exit(0);
}

writeFileSync(target, text);
const counts = registry.specs
  .map((spec) => `${spec.key}=${compiled.domains[spec.key]?.length ?? 0}`)
  .join(" ");
console.log(
  `profiles:gen: wrote ${PROFILES_GENERATED_PATH} (${compiled.profiles.length} profile(s): ${counts})`,
);
