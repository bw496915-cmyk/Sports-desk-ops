#!/usr/bin/env bun
/** Private R2 reports only. Session renewal belongs to the existing session job. */
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { buildAgentDirectoryFeed } from "../lib/agent_directory_feed.ts";
import { PROBE_HOST } from "../lib/f402_hierarchy_config.ts";
import { buildListAgentsReplayPlan } from "../lib/f402_hierarchy_replay.ts";
import {
  createF402ReplayTransport,
  type F402ReplayTransport,
} from "../lib/f402_replay_transport.ts";
import { capturePendingFeed } from "../lib/pending_feed.ts";
import { R2S3Client } from "../lib/r2_s3_client.ts";
import {
  F402_KEYCHAIN_NAMES,
  readSecretCanonicalThenLegacy,
  SecretsService,
} from "../lib/secrets.ts";
import { isRecord, sha256Hex } from "../lib/shared_primitives.ts";

const bucket = "sportsdesk-ops-reports";
const feedKeys = {
  pending: "f402-pending/latest.json",
  tree: "agent-tree/latest.json",
  index: "agent-index/latest.json",
} as const;
type FeedKey = (typeof feedKeys)[keyof typeof feedKeys];
type Store = Pick<R2S3Client, "bucket" | "getObject" | "writeWithMetadata">;
type RequestReport = F402ReplayTransport["fetch"];
type Snapshot = {
  key: FeedKey;
  etag: string;
  time: number;
  data: Record<string, unknown>;
};
const boundedFetch = Object.assign(
  (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
    fetch(input, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(45000),
    }),
  { preconnect: fetch.preconnect },
);

function fail(reason: string): never {
  throw new Error("ERR_REPORT_FEEDS_" + reason);
}

export async function openReportsBucket() {
  const env: Record<string, string> = {};
  for (const key of [
    "R2_ACCESS_KEY_ID",
    "R2_SECRET_ACCESS_KEY",
    "CLOUDFLARE_ACCOUNT_ID",
    "R2_BUCKET_NAME",
  ]) {
    // Background launchd jobs can be suspended past an interactive lookup's 500 ms budget.
    const value = (await SecretsService.get(Bun.secrets, key, 5000))?.trim();
    if (!value) fail("CREDENTIALS");
    env[key] = value;
  }
  if (
    env.R2_BUCKET_NAME !== bucket ||
    !/^[a-f0-9]{32}$/i.test(env.CLOUDFLARE_ACCOUNT_ID!)
  )
    fail("BUCKET");
  return R2S3Client.fromEnv(env) ?? fail("CLIENT");
}

async function readSnapshot(store: Store, key: FeedKey): Promise<Snapshot> {
  if (store.bucket !== bucket) fail("BUCKET");
  const result = await store.getObject(key, { fetchImpl: boundedFetch });
  if (result.status !== 200 || !result.etag || result.etag.startsWith("W/"))
    fail("MISSING_PREDECESSOR");
  const data: unknown = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(result.body),
  );
  if (!isRecord(data) || data.schemaVersion !== 1) fail("SCHEMA");
  const timestamp = data.observedAt ?? data.generatedAt;
  if (typeof timestamp !== "string" || !Number.isFinite(Date.parse(timestamp)))
    fail("TIMESTAMP");
  const time = Date.parse(timestamp);
  if (time > Date.now()) fail("FUTURE_PREDECESSOR");
  return { key, etag: result.etag, time, data };
}

async function replaceSnapshot(
  store: Store,
  prior: Snapshot,
  body: string,
  observedAt: string,
  writeId: string,
  publish: boolean,
) {
  const bytes = new TextEncoder().encode(body);
  const sha256 = sha256Hex(bytes);
  const time = Date.parse(observedAt);
  if (!(time > prior.time && time <= Date.now() && Date.now() - time < 300000))
    fail("STALE_CAPTURE");
  const receipt = {
    key: prior.key,
    observedAt,
    sha256,
    byteLength: bytes.byteLength,
  };
  if (!publish) return { ...receipt, verified: false };
  const pending = prior.key === feedKeys.pending;
  const data = JSON.parse(body);
  await store.writeWithMetadata(prior.key, bytes, {
    type: "application/json",
    cacheControl: "no-store",
    ifMatch: prior.etag,
    retry: 0,
    fetchImpl: boundedFetch,
    metadata: {
      "write-id": writeId,
      "observed-at": observedAt,
      "generated-at": data.generatedAt,
      "schema-version": "1",
      sha256,
      source: pending ? "f402-pending" : "getListAgenstByAgent",
      ...(pending ? { "desk-date": data.deskDate, pii: "none" } : {}),
    },
  });
  const check = await store.getObject(prior.key, { fetchImpl: boundedFetch });
  if (
    check.status !== 200 ||
    check.body.byteLength !== bytes.byteLength ||
    sha256Hex(check.body) !== sha256
  )
    fail("VERIFY");
  return { ...receipt, verified: true };
}

export async function refreshPendingReport(
  store: Store,
  request: RequestReport,
  agent: string,
  publish: boolean,
) {
  const prior = await readSnapshot(store, feedKeys.pending);
  if (prior.data.kind !== "f402-pending") fail("PENDING_SCHEMA");
  const result = await capturePendingFeed(agent, agent, (body) =>
    request(PROBE_HOST + "/cloud/api/Manager/getPending", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(60000),
    }),
  );
  const writeId = crypto.randomUUID();
  const object = await replaceSnapshot(
    store,
    prior,
    result.body,
    result.observedAt,
    writeId,
    publish,
  );
  return {
    writeId,
    rowCount: result.rowCount,
    ticketCount: result.ticketCount,
    object,
  };
}

async function readDirectoryScope() {
  const file = join(
    homedir(),
    ".local/state/sportsdesk/report-directory-scope.json",
  );
  const info = await stat(file);
  if (!info.isFile() || (info.mode & 0o077) !== 0) fail("SCOPE_PERMISSIONS");
  const scope: unknown = JSON.parse(await readFile(file, "utf8"));
  if (
    !isRecord(scope) ||
    typeof scope.agentID !== "string" ||
    !scope.agentID.trim() ||
    typeof scope.agentType !== "string" ||
    !scope.agentType.trim()
  )
    fail("SCOPE");
  return { agentID: scope.agentID, agentType: scope.agentType };
}

export async function refreshDirectoryReports(
  store: Store,
  request: RequestReport,
  scope: { agentID: string; agentType: string },
  publish: boolean,
  scheduled = false,
) {
  const [tree, index] = await Promise.all([
    readSnapshot(store, feedKeys.tree),
    readSnapshot(store, feedKeys.index),
  ]);
  if (
    !isRecord(tree.data.nodes) ||
    !isRecord(index.data.agents) ||
    !Array.isArray(tree.data.roots) ||
    !tree.data.roots.length
  )
    fail("DIRECTORY_SCHEMA");
  // Retry an interrupted pair at the next interval, even if one object is recent.
  if (
    scheduled &&
    tree.time === index.time &&
    Date.now() - tree.time < 6 * 3600000
  )
    return { current: true };
  const plan = buildListAgentsReplayPlan(
    { agentID: scope.agentID, accountInfo: { AgentType: scope.agentType } },
    { agentOwner: scope.agentID },
  );
  const response = await request(plan.url, {
    method: plan.method,
    headers: plan.headers,
    body: plan.body.toString(),
    redirect: "error",
    signal: AbortSignal.timeout(60000),
  });
  if (
    response.status !== 200 ||
    response.redirected ||
    !(Number(response.headers.get("age") ?? 0) <= 60)
  )
    fail("HIERARCHY_HTTP");
  const text = await response.text();
  const observedAt = new Date().toISOString();
  const directory = await buildAgentDirectoryFeed(
    text,
    scope.agentID,
    observedAt,
  );
  const next = JSON.parse(directory.tree);
  // The account above this subtree can also return a broader report with the same number of roots.
  if (
    tree.data.roots.length !== directory.rootCount ||
    !tree.data.roots.every(
      (key) => typeof key === "string" && next.roots.includes(key),
    )
  )
    fail("ROOTS_CHANGED");
  if (Date.parse(observedAt) <= Math.max(tree.time, index.time))
    fail("STALE_CAPTURE");
  const writeId = crypto.randomUUID();
  const indexReceipt = await replaceSnapshot(
    store,
    index,
    directory.index,
    observedAt,
    writeId,
    publish,
  );
  const treeReceipt = await replaceSnapshot(
    store,
    tree,
    directory.tree,
    observedAt,
    writeId,
    publish,
  );
  return {
    writeId,
    agentCount: directory.agentCount,
    rootCount: directory.rootCount,
    objects: [indexReceipt, treeReceipt],
  };
}

async function main() {
  const args = process.argv.slice(2);
  const mode = args[0];
  const scope = args[1] ?? "both";
  if (
    args.length > 2 ||
    !["pending", "directory", "both"].includes(scope) ||
    (mode !== "--dry-run" && mode !== "--publish" && mode !== "--scheduled")
  )
    fail("ARGUMENTS");
  const store = await openReportsBucket();
  const transport = await createF402ReplayTransport({ remintOn401: false });
  const request: RequestReport = (url, options) =>
    transport.fetch(url, options);
  const publish = mode !== "--dry-run";
  try {
    for (const feed of ["pending", "directory"]) {
      if (scope !== "both" && scope !== feed) continue;
      try {
        const receipt =
          feed === "pending"
            ? await refreshPendingReport(
                store,
                request,
                (await readSecretCanonicalThenLegacy(
                  F402_KEYCHAIN_NAMES.agentId,
                )) ?? fail("AGENT"),
                publish,
              )
            : await refreshDirectoryReports(
                store,
                request,
                await readDirectoryScope(),
                publish,
                mode === "--scheduled",
              );
        console.log(JSON.stringify({ feed, mode, ...receipt }));
      } catch (error) {
        reportFailure(feed, error);
      }
    }
  } finally {
    await transport.close();
  }
}

function reportFailure(feed: string, error: unknown) {
  const code =
    error instanceof Error &&
    /^ERR_(?:PENDING_FEED|REPORT_FEEDS|AGENT_DIRECTORY)_[A-Z_]+$/.test(
      error.message,
    )
      ? error.message
      : "ERR_REPORT_FEEDS_REQUEST";
  console.error(JSON.stringify({ feed, code }));
  process.exitCode = 1;
}
if (import.meta.main)
  await main().catch((error: unknown) => reportFailure("reports", error));
