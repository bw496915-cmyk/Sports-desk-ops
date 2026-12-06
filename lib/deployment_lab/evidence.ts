/**
 * @file lib/deployment_lab/evidence.ts
 * @description Raw evidence boundary: deterministic hashing, JSONL integrity, evidence
 * builders for every source, and best-effort live collectors. Evaluation never reads a
 * service directly; it reads evidence produced here.
 */

import { resolve4, resolveCname } from "node:dns/promises";

import {
  rawEvidenceSchema,
  type DeploymentManifest,
  type EvidenceSource,
  type SurfaceProvenance,
  type RawEvidence,
} from "./contracts.ts";

export class EvidenceIntegrityError extends Error {
  override name = "EvidenceIntegrityError";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function stableStringify(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
      .join(",")}}`;
  }
  throw new TypeError(`unsupported evidence value: ${typeof value}`);
}

export function sha256Hex(value: string): string {
  return new Bun.CryptoHasher("sha256").update(value).digest("hex");
}

export function evidenceHash(input: {
  readonly payload: unknown;
  readonly rawText?: string;
}): string {
  return sha256Hex(input.rawText ?? stableStringify(input.payload));
}

export interface EvidenceInput {
  readonly id: string;
  readonly source: EvidenceSource;
  readonly subject: string;
  readonly observedAt: string;
  readonly collectedAt: string;
  readonly provenance: RawEvidence["provenance"];
  readonly payload: unknown;
  readonly rawText?: string;
}

export function makeEvidence(input: EvidenceInput): RawEvidence {
  const candidate = {
    schemaVersion: 1,
    ...input,
    contentHash: evidenceHash(input),
  };
  return rawEvidenceSchema.parse(candidate);
}

export function verifyEvidence(evidence: RawEvidence): void {
  const expected = evidenceHash({
    payload: evidence.payload,
    ...(evidence.rawText === undefined ? {} : { rawText: evidence.rawText }),
  });
  if (expected !== evidence.contentHash) {
    throw new EvidenceIntegrityError(
      `evidence ${evidence.id} hash mismatch: expected ${expected}, got ${evidence.contentHash}`,
    );
  }
}

export function loadEvidenceJsonl(text: string): RawEvidence[] {
  const evidence: RawEvidence[] = [];
  const lines = text.split("\n");
  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      throw new EvidenceIntegrityError(
        `evidence line ${index + 1} is not JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const row = rawEvidenceSchema.parse(parsed);
    verifyEvidence(row);
    evidence.push(row);
  }
  if (evidence.length === 0) {
    throw new EvidenceIntegrityError("evidence file contains no rows");
  }
  return evidence;
}

export function serializeEvidence(evidence: RawEvidence): string {
  return JSON.stringify(evidence);
}

export interface HttpSnapshot {
  readonly url: string;
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly redirectedTo?: string;
  readonly observedAt: string;
  readonly collectedAt: string;
}

export const SENSITIVE_HEADER_NAMES = new Set([
  "authorization",
  "cookie",
  "set-cookie",
  "cf_authorization",
  "cf-access-client-secret",
  "cf-access-jwt-assertion",
  "proxy-authorization",
]);

export const SENSITIVE_QUERY_NAMES =
  /token|secret|signature|sig|credential|password|auth/i;

export function sanitizeHttpUrl(raw: string): string {
  try {
    const url = new URL(raw);
    for (const key of [...url.searchParams.keys()]) {
      if (SENSITIVE_QUERY_NAMES.test(key))
        url.searchParams.set(key, "REDACTED");
    }
    return url.toString();
  } catch {
    return raw.replace(
      /([?&](?:[^=&]*(?:token|secret|signature|sig|credential|password|auth)[^=&]*)=)[^&]*/gi,
      "$1REDACTED",
    );
  }
}

export function sanitizeHeaders(
  headers: Readonly<Record<string, string>>,
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const key = name.toLowerCase();
    clean[name] = SENSITIVE_HEADER_NAMES.has(key) ? "REDACTED" : value;
  }
  return clean;
}

export function httpEvidence(
  id: string,
  subject: string,
  snapshot: HttpSnapshot,
): RawEvidence {
  const url = sanitizeHttpUrl(snapshot.url);
  const headers = sanitizeHeaders(snapshot.headers);
  return makeEvidence({
    id,
    source: "http",
    subject,
    observedAt: snapshot.observedAt,
    collectedAt: snapshot.collectedAt,
    provenance: {
      adapter: "http-manual-redirect",
      url,
      httpStatus: snapshot.status,
      headers,
    },
    payload: {
      url,
      status: snapshot.status,
      headers,
      body: snapshot.body,
      ...(snapshot.redirectedTo === undefined
        ? {}
        : { redirectedTo: sanitizeHttpUrl(snapshot.redirectedTo) }),
    },
    rawText: snapshot.body,
  });
}

export function dnsEvidence(
  id: string,
  host: string,
  addresses: readonly string[],
  observedAt: string,
  collectedAt: string,
): RawEvidence {
  return makeEvidence({
    id,
    source: "dns",
    subject: host,
    observedAt,
    collectedAt,
    provenance: { adapter: "dns-addresses", command: `resolve ${host}` },
    payload: { host, addresses },
  });
}

export interface RexSnapshot {
  readonly endpoint: string;
  readonly socketExists: boolean;
  readonly whoami: unknown;
  readonly clients: unknown;
  readonly actionsOk: boolean;
  readonly webClientStatus: number | null;
  readonly webClientLocation: string | null;
}

export function rexEvidence(
  snapshot: RexSnapshot,
  observedAt: string,
  collectedAt: string,
): RawEvidence {
  return makeEvidence({
    id: "rex-control",
    source: "rex",
    subject: "control-plane",
    observedAt,
    collectedAt,
    provenance: {
      adapter: "rex-cli",
      command: "rex whoami --json; rex client ls --json; rex -C app actions",
    },
    payload: snapshot,
  });
}

export function daemonEvidence(
  payload: unknown,
  httpStatus: number,
  observedAt: string,
  collectedAt: string,
  headers: Readonly<Record<string, string>> = {},
): RawEvidence {
  return makeEvidence({
    id: "daemon-health",
    source: "daemon",
    subject: "sportsdesk-daemon",
    observedAt,
    collectedAt,
    provenance: {
      adapter: "daemon-health-http",
      url: "http://127.0.0.1:4020/health",
      httpStatus,
      headers: { ...headers },
    },
    payload,
    rawText: typeof payload === "string" ? payload : stableStringify(payload),
  });
}

export function liveBetsEvidence(
  payload: unknown,
  httpStatus: number,
  observedAt: string,
  collectedAt: string,
): RawEvidence {
  return makeEvidence({
    id: "live-bets",
    source: "live_bets",
    subject: "live-bets-v2",
    observedAt,
    collectedAt,
    provenance: {
      adapter: "live-bets-http",
      url: "http://127.0.0.1:4020/api/v2/live-bets?source=db&fallback=strict",
      httpStatus,
    },
    payload,
    rawText: typeof payload === "string" ? payload : stableStringify(payload),
  });
}

export function statusEvidence(
  raw: string,
  observedAt: string,
  collectedAt: string,
): RawEvidence {
  return makeEvidence({
    id: "dx-status",
    source: "status",
    subject: "dx-status",
    observedAt,
    collectedAt,
    provenance: { adapter: "dx-status", command: "./bin/dx status" },
    payload: { raw },
    rawText: raw,
  });
}

export function gitEvidence(
  gitSha: string,
  observedAt: string,
  collectedAt: string,
): RawEvidence {
  return makeEvidence({
    id: "git-tip",
    source: "git",
    subject: "repo-tip",
    observedAt,
    collectedAt,
    provenance: {
      adapter: "git-rev-parse",
      command: "git rev-parse --short HEAD",
    },
    payload: { gitSha },
  });
}

export function deploymentEvidence(
  gitSha: string,
  artifactHash: string,
  source: string,
  observedAt: string,
  collectedAt: string,
  surfaces?: readonly SurfaceProvenance[],
): RawEvidence {
  return makeEvidence({
    id: "deployment-manifest",
    source: "deployment",
    subject: "deployment-manifest",
    observedAt,
    collectedAt,
    provenance: {
      adapter: "deployment-manifest",
      command: "fixture deployment manifest",
    },
    payload: {
      gitSha,
      artifactHash,
      source,
      ...(surfaces === undefined ? {} : { surfaces }),
    },
  });
}

export function deploymentManifestEvidence(
  manifest: DeploymentManifest,
  observedAt: string,
  collectedAt: string,
): RawEvidence {
  return makeEvidence({
    id: "deployment-manifest",
    source: "deployment",
    subject: "deployment-manifest",
    observedAt,
    collectedAt,
    provenance: {
      adapter: "deployment-manifest-r2",
      command: `R2 ${manifest.source} deployment manifest`,
    },
    payload: {
      ...manifest,
      ...(manifest.surfaces === undefined
        ? {}
        : { surfaces: manifest.surfaces }),
    },
  });
}

export interface JournalSnapshot {
  readonly sshReachable: boolean;
  readonly lines: readonly string[];
  readonly error: string | null;
}

export function journalEvidence(
  snapshot: JournalSnapshot,
  observedAt: string,
  collectedAt: string,
): RawEvidence {
  return makeEvidence({
    id: "vps-journal",
    source: "journal",
    subject: "sportsdesk-ops",
    observedAt,
    collectedAt,
    provenance: {
      adapter: "ssh-journal",
      command:
        "ssh bet-ticker-vps journalctl -u sportsdesk-ops -n 30 --no-pager",
    },
    payload: snapshot,
  });
}

function nowPair(): { observedAt: string; collectedAt: string } {
  const now = new Date().toISOString();
  return { observedAt: now, collectedAt: now };
}

function headerRecord(headers: Headers): Record<string, string> {
  return Object.fromEntries(headers.entries());
}

export async function collectHttpEvidence(
  id: string,
  subject: string,
  url: string,
): Promise<RawEvidence> {
  const started = nowPair();
  try {
    const response = await fetch(url, {
      redirect: "manual",
      headers: { accept: "text/html,application/json;q=0.9,*/*;q=0.8" },
    });
    const body = await response.text();
    return httpEvidence(id, subject, {
      url,
      status: response.status,
      headers: headerRecord(response.headers),
      body,
      ...(response.headers.get("location") === null
        ? {}
        : { redirectedTo: response.headers.get("location") ?? "" }),
      observedAt: started.observedAt,
      collectedAt: new Date().toISOString(),
    });
  } catch (error) {
    return httpEvidence(id, subject, {
      url,
      status: 0,
      headers: {},
      body: `unreachable: ${error instanceof Error ? error.message : String(error)}`,
      observedAt: started.observedAt,
      collectedAt: new Date().toISOString(),
    });
  }
}

export async function collectDnsEvidence(host: string): Promise<RawEvidence> {
  const observedAt = new Date().toISOString();
  let addresses: string[] = [];
  try {
    const [a, cname] = await Promise.all([
      resolve4(host).catch(() => []),
      resolveCname(host).catch(() => []),
    ]);
    addresses = [...a, ...cname];
  } catch {
    addresses = [];
  }
  return dnsEvidence(
    `dns-${host}`,
    host,
    addresses,
    observedAt,
    new Date().toISOString(),
  );
}

export async function collectDaemonEvidence(url: string): Promise<RawEvidence> {
  const observedAt = new Date().toISOString();
  try {
    const response = await fetch(url, { redirect: "manual" });
    const text = await response.text();
    let payload: unknown = text;
    try {
      payload = JSON.parse(text);
    } catch {
      // Keep the raw body; the evaluator will mark unparseable health UNKNOWN.
    }
    return daemonEvidence(
      payload,
      response.status,
      observedAt,
      new Date().toISOString(),
      headerRecord(response.headers),
    );
  } catch (error) {
    return daemonEvidence(
      { error: error instanceof Error ? error.message : String(error) },
      0,
      observedAt,
      new Date().toISOString(),
    );
  }
}

export async function collectLiveBetsEvidence(
  url: string,
): Promise<RawEvidence> {
  const observedAt = new Date().toISOString();
  try {
    const response = await fetch(url, { redirect: "manual" });
    const text = await response.text();
    let payload: unknown = text;
    try {
      payload = JSON.parse(text);
    } catch {
      // Raw text without a parseable payload becomes UNKNOWN in evaluation.
    }
    return liveBetsEvidence(
      payload,
      response.status,
      observedAt,
      new Date().toISOString(),
    );
  } catch (error) {
    return liveBetsEvidence(
      { error: error instanceof Error ? error.message : String(error) },
      0,
      observedAt,
      new Date().toISOString(),
    );
  }
}

export function collectStatusEvidence(repo: string): RawEvidence {
  const observedAt = new Date().toISOString();
  const result = Bun.spawnSync(["./bin/dx", "status"], {
    cwd: repo,
    stdout: "pipe",
    stderr: "pipe",
  });
  const raw = result.stdout.toString() + result.stderr.toString();
  return statusEvidence(raw, observedAt, new Date().toISOString());
}

function appClientIdFromClientsText(text: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed["clients"])) return null;
  for (const row of parsed["clients"]) {
    if (!isRecord(row)) continue;
    const info = row["info"];
    if (!isRecord(info) || info["kind"] !== "app") continue;
    const clientId = row["client_id"];
    if (typeof clientId === "string") return clientId;
  }
  return null;
}

export function collectRexEvidence(endpoint?: string): RawEvidence {
  const observedAt = new Date().toISOString();
  const base = endpoint === undefined ? ["rex"] : ["rex", "-S", endpoint];
  const run = (args: readonly string[]) =>
    Bun.spawnSync([...base, ...args, "--json"], {
      stdout: "pipe",
      stderr: "pipe",
    });
  const whoami = run(["whoami"]);
  const clients = run(["client", "ls"]);
  const whoamiText = whoami.stdout.toString();
  const appId =
    clients.exitCode === 0
      ? appClientIdFromClientsText(clients.stdout.toString())
      : null;
  const actionsOk =
    appId === null
      ? false
      : Bun.spawnSync([...base, "-C", appId, "actions"], {
          stdout: "ignore",
          stderr: "ignore",
        }).exitCode === 0;
  let webClientStatus: number | null = null;
  let webClientLocation: string | null = null;
  try {
    const web = Bun.spawnSync(
      [
        "curl",
        "-sS",
        "-o",
        "/dev/null",
        "-w",
        "%{http_code} %{redirect_url}",
        "https://rex.superlogical.com/",
      ],
      { stdout: "pipe", stderr: "ignore" },
    );
    const [code, location] = web.stdout.toString().trim().split(" ", 2);
    webClientStatus = Number.parseInt(code ?? "", 10);
    webClientLocation = location ?? null;
  } catch {
    webClientStatus = null;
  }
  return rexEvidence(
    {
      endpoint: endpoint ?? "rex-auto",
      socketExists: whoami.exitCode === 0,
      whoami: whoamiText === "" ? null : whoamiText,
      clients: clients.exitCode === 0 ? clients.stdout.toString() : null,
      actionsOk,
      webClientStatus,
      webClientLocation,
    },
    observedAt,
    new Date().toISOString(),
  );
}

export function collectGitEvidence(repo: string): RawEvidence {
  const observedAt = new Date().toISOString();
  const result = Bun.spawnSync(["git", "rev-parse", "--short", "HEAD"], {
    cwd: repo,
    stdout: "pipe",
    stderr: "pipe",
  });
  const gitSha =
    result.exitCode === 0 ? result.stdout.toString().trim() : "UNKNOWN";
  return gitEvidence(gitSha, observedAt, new Date().toISOString());
}

export function collectJournalEvidence(): RawEvidence {
  const observedAt = new Date().toISOString();
  try {
    const result = Bun.spawnSync(
      [
        "ssh",
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=6",
        "bet-ticker-vps",
        "journalctl -u sportsdesk-ops -n 30 --no-pager",
      ],
      { stdout: "pipe", stderr: "pipe", timeout: 10_000 },
    );
    const lines = result.stdout
      .toString()
      .split("\n")
      .filter((line) => line !== "");
    return journalEvidence(
      {
        sshReachable: result.exitCode === 0,
        lines,
        error: result.exitCode === 0 ? null : result.stderr.toString(),
      },
      observedAt,
      new Date().toISOString(),
    );
  } catch (error) {
    return journalEvidence(
      {
        sshReachable: false,
        lines: [],
        error: error instanceof Error ? error.message : String(error),
      },
      observedAt,
      new Date().toISOString(),
    );
  }
}

export interface LiveCollectionOptions {
  readonly repo: string;
  readonly daemonOrigin?: string;
  readonly rexEndpoint?: string;
  readonly includeStatus?: boolean;
  readonly deploymentManifest?: DeploymentManifest | null;
}

/**
 * Best-effort live collection. No credentials are sent; redirects stay manual so an
 * Access login page is recorded as evidence rather than followed.
 */
export async function collectLiveEvidence(
  options: LiveCollectionOptions,
): Promise<RawEvidence[]> {
  const daemon = options.daemonOrigin ?? "http://127.0.0.1:4020";
  const [scalar, docs, r2Graph, r2Spec, docsDns, daemonHealth, liveBets] =
    await Promise.all([
      collectHttpEvidence(
        "http-scalar",
        "scalar-docs",
        "https://fantasy402-docs-4ay.pages.dev/",
      ),
      collectHttpEvidence(
        "http-docs",
        "docs-domain",
        "https://docs.bookdeskops.com/",
      ),
      collectHttpEvidence(
        "http-r2-graph",
        "r2-graph",
        "https://pub-d061f943df0e4477ba7ff200721eddb1.r2.dev/graph.html",
      ),
      collectHttpEvidence(
        "http-r2-spec",
        "r2-openapi",
        "https://pub-d061f943df0e4477ba7ff200721eddb1.r2.dev/openapi.json",
      ),
      collectDnsEvidence("docs.bookdeskops.com"),
      collectDaemonEvidence(`${daemon}/health`),
      collectLiveBetsEvidence(
        `${daemon}/api/v2/live-bets?source=db&fallback=strict`,
      ),
    ]);
  const evidence = [
    scalar,
    docs,
    r2Graph,
    r2Spec,
    docsDns,
    daemonHealth,
    liveBets,
    collectRexEvidence(options.rexEndpoint),
    collectGitEvidence(options.repo),
    collectJournalEvidence(),
  ];
  if (
    options.deploymentManifest !== undefined &&
    options.deploymentManifest !== null
  ) {
    evidence.push(
      deploymentManifestEvidence(
        options.deploymentManifest,
        new Date().toISOString(),
        new Date().toISOString(),
      ),
    );
  }
  if (options.includeStatus !== false) {
    evidence.push(collectStatusEvidence(options.repo));
  }
  return evidence;
}
