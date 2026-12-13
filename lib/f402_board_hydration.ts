import { assertR2S3Endpoint } from "./r2_s3_client.ts";
import { isRecord, sha256Hex } from "./shared_primitives.ts";
import {
  type BoardMatchupEntry,
  MatchupBoardIndex,
  normalizeBoardRotation,
  parseF402SelectionField,
} from "./f402_ticker_telegram.ts";

export const DOMAIN_FANTASY_402 = "DOMAIN_FANTASY_402" as const;
export const DOMAIN_PARTNER_118 = "DOMAIN_PARTNER_118" as const;
export const DOMAIN_R2_CONTROL = "DOMAIN_R2_CONTROL" as const;

export type SourceDomainId =
  | typeof DOMAIN_FANTASY_402
  | typeof DOMAIN_PARTNER_118
  | typeof DOMAIN_R2_CONTROL;

export type EndpointPlane =
  "operational_exposure" | "reporting" | "r2_cas_storage";

export type BoardEndpointId =
  "F402_MANAGER_PENDING" | "F402_REPORT_PENDING" | "R2_BOARD_MANIFEST";

export type R2AccountId = string;
export type R2AccessKeyId = string;

export type OpsErrorCode =
  "ERR_OPS_INVARIANT" | "ERR_DOD_WIRE_VERSION" | "ERR_OPS_QUEUE_FULL";

export class OpsError extends Error {
  public readonly code: OpsErrorCode;

  constructor(code: OpsErrorCode, message: string, options?: ErrorOptions) {
    super(`${code}: ${message}`, options);
    this.name = "OpsError";
    this.code = code;
  }
}

export interface EndpointContractSpec {
  readonly endpointId: BoardEndpointId;
  readonly domainId: SourceDomainId;
  readonly plane: EndpointPlane;
  readonly method: "GET" | "POST";
  readonly path: string;
}

export const ENDPOINT_CONTRACTS = {
  F402_MANAGER_PENDING: {
    endpointId: "F402_MANAGER_PENDING",
    domainId: DOMAIN_FANTASY_402,
    plane: "operational_exposure",
    method: "POST",
    path: "/cloud/api/Manager/getPending",
  },
  F402_REPORT_PENDING: {
    endpointId: "F402_REPORT_PENDING",
    domainId: DOMAIN_FANTASY_402,
    plane: "reporting",
    method: "POST",
    path: "/cloud/api/Report/Pending",
  },
} as const satisfies Record<string, EndpointContractSpec>;

export function assertEndpointContract(
  contract: EndpointContractSpec,
  expectedDomain: SourceDomainId,
  expectedPlane: EndpointPlane,
): void {
  if (contract.domainId !== expectedDomain) {
    throw new OpsError(
      "ERR_OPS_INVARIANT",
      `Expected domainId=${expectedDomain}, got ${contract.domainId}`,
    );
  }
  if (contract.plane !== expectedPlane) {
    throw new OpsError(
      "ERR_OPS_INVARIANT",
      `Expected plane=${expectedPlane}, got ${contract.plane}`,
    );
  }
}

export interface WallClock {
  nowMs(): number;
}

export interface MonotonicClock {
  nowNs(): bigint;
}

export interface SigV4R2Credentials {
  readonly accountId: R2AccountId;
  readonly bucket: string;
  readonly accessKeyId: R2AccessKeyId;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
  readonly endpointOrigin?: string;
}

export interface R2BoardManifest {
  readonly schema_version: number;
  readonly generation_u32: number;
  readonly r2PublishedAtEpochMs: number;
  readonly dataWindowMaxEpochMs: number;
  readonly poison_bit: number;
  readonly circuit_state: string;
  readonly chunkKey: string;
  readonly chunkSha256: string;
  readonly entryCount: number;
}

export type BoardHydrationFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface HydrateBoardFromR2Options {
  readonly manifestKey?: string;
  readonly prevETag?: string | null;
  readonly maxAgeMs?: number;
  readonly maxEntries?: number;
  readonly timeoutMs?: number;
  readonly fetchImpl?: BoardHydrationFetch;
}

export interface HydrateBoardCombinedOptions extends HydrateBoardFromR2Options {
  readonly pendingContract: EndpointContractSpec;
  readonly pendingRows: readonly unknown[];
  readonly maxPendingRows?: number;
}

export interface BoardHydrationResult {
  readonly boardIndex: MatchupBoardIndex;
  readonly unchanged: boolean;
  readonly eTag: string | null;
  readonly generationU32: number;
  readonly r2PublishedAtEpochMs: number;
  readonly dataWindowMaxEpochMs: number;
  readonly r2EntryCount: number;
  readonly pendingOverlayCount: number;
  readonly elapsedNs: bigint;
}

const DEFAULT_MANIFEST_KEY = "manifests/board-matchups/latest" as const;
const DEFAULT_MAX_AGE_MS = 15 * 60 * 1000;
const DEFAULT_MAX_R2_ENTRIES = 4096 as const;
const DEFAULT_MAX_PENDING_ROWS = 8192 as const;
const DEFAULT_TIMEOUT_MS = 5000 as const;
const MAX_R2_ENDPOINT_BYTES = 2048 as const;

const UTF8_BOM_0 = 0xef as const;
const UTF8_BOM_1 = 0xbb as const;
const UTF8_BOM_2 = 0xbf as const;
const BYTE_LESS_THAN = 0x3c as const; // '<'

const HEX_CHARS = "0123456789abcdef" as const;
const EMPTY_PAYLOAD = new Uint8Array(0);
const textDecoder = new TextDecoder();

// Hoisted alias lists for live Manager/getPending rows (zero per-row array allocation)
const PENDING_WAGER_TYPE_KEYS = ["WagerType", "wagerType"] as const;
const PENDING_SPORT_KEYS = [
  "SportType",
  "sportType",
  "Sport",
  "sport",
] as const;
const PENDING_SUBSPORT_KEYS = [
  "SportSubType",
  "sportSubType",
  "SubSport",
  "subSport",
] as const;
const PENDING_GAME_KEYS = [
  "Game",
  "game",
  "Event",
  "event",
  "Matchup",
  "matchup",
] as const;
const PENDING_SELECTION_KEYS = ["Selection", "selection"] as const;
const PENDING_AWAY_TEAM_KEYS = [
  "Team1Name",
  "team1Name",
  "AwayTeam",
  "awayTeam",
  "Team1",
  "team1",
] as const;
const PENDING_HOME_TEAM_KEYS = [
  "Team2Name",
  "team2Name",
  "HomeTeam",
  "homeTeam",
  "Team2",
  "team2",
] as const;
const PENDING_AWAY_ROT_KEYS = [
  "Team1RotNum",
  "team1RotNum",
  "AwayRot",
  "awayRot",
  "RotNum",
  "rotNum",
] as const;
const PENDING_HOME_ROT_KEYS = [
  "Team2RotNum",
  "team2RotNum",
  "HomeRot",
  "homeRot",
] as const;

function validateR2EndpointOrigin(endpointOrigin: string): URL {
  if (
    endpointOrigin.length > MAX_R2_ENDPOINT_BYTES ||
    endpointOrigin.includes("\\")
  ) {
    throw new OpsError(
      "ERR_OPS_INVARIANT",
      "R2 endpointOrigin exceeds byte limit or contains backslash",
    );
  }
  try {
    assertR2S3Endpoint(endpointOrigin);
  } catch (error) {
    throw new OpsError(
      "ERR_OPS_INVARIANT",
      error instanceof Error ? error.message : String(error),
      { cause: error },
    );
  }
  const parsed = new URL(endpointOrigin);
  if (parsed.protocol !== "https:") {
    throw new OpsError(
      "ERR_OPS_INVARIANT",
      `R2 endpointOrigin must use https:, got ${parsed.protocol}`,
    );
  }
  const hostLower = parsed.hostname.toLowerCase();
  if (hostLower === "r2.dev" || hostLower.endsWith(".r2.dev")) {
    throw new OpsError(
      "ERR_OPS_INVARIANT",
      "R2 endpointOrigin must not target *.r2.dev",
    );
  }
  return parsed;
}

/**
 * Seals Cloudflare R2 credentials with [Bun.inspect.custom] and toJSON() redaction
 * so accidental console.log, Bun.inspect, or JSON.stringify dumps never leak keys.
 */
export class SealedR2Config {
  public readonly accountId: R2AccountId;
  public readonly bucket: string;
  public readonly endpointOrigin: string;
  readonly #accessKeyId: R2AccessKeyId;
  readonly #secretAccessKey: string;
  readonly #sessionToken: string | undefined;

  constructor(creds: SigV4R2Credentials) {
    if (
      !creds.accountId ||
      !creds.bucket ||
      !creds.accessKeyId ||
      !creds.secretAccessKey
    ) {
      throw new OpsError(
        "ERR_OPS_INVARIANT",
        "SigV4 R2 config requires non-empty accountId, bucket, accessKeyId, and secretAccessKey",
      );
    }
    const rawOrigin =
      creds.endpointOrigin ??
      `https://${creds.accountId}.r2.cloudflarestorage.com`;
    const parsedOrigin = validateR2EndpointOrigin(rawOrigin);

    this.accountId = creds.accountId;
    this.bucket = creds.bucket;
    this.endpointOrigin = parsedOrigin.origin;
    this.#accessKeyId = creds.accessKeyId;
    this.#secretAccessKey = creds.secretAccessKey;
    this.#sessionToken = creds.sessionToken;
  }

  public getAccessKeyId(): R2AccessKeyId {
    return this.#accessKeyId;
  }

  public getSecretAccessKey(): string {
    return this.#secretAccessKey;
  }

  public getSessionToken(): string | undefined {
    return this.#sessionToken;
  }

  public [Symbol.for("nodejs.util.inspect.custom")](): Record<string, unknown> {
    return {
      accountId: this.accountId,
      bucket: this.bucket,
      endpointOrigin: this.endpointOrigin,
      accessKeyId: "[REDACTED_SECRET]",
      secretAccessKey: "[REDACTED_SECRET]",
      hasSessionToken: this.#sessionToken !== undefined,
    };
  }

  public toJSON(): Record<string, unknown> {
    return {
      accountId: this.accountId,
      bucket: this.bucket,
      endpointOrigin: this.endpointOrigin,
      accessKeyId: "[REDACTED_SECRET]",
      secretAccessKey: "[REDACTED_SECRET]",
    };
  }
}

/** Rejects local filesystem paths (.json, .jsonl, .sqlite, file://) before any I/O. */
export function assertRemoteR2ObjectKey(key: string): void {
  const trimmed = key.trim();
  if (trimmed.length === 0) {
    throw new OpsError("ERR_OPS_INVARIANT", "R2 object key must be non-empty");
  }
  const lower = trimmed.toLowerCase();
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("./") ||
    trimmed.startsWith("../") ||
    lower.startsWith("file://") ||
    lower.endsWith(".json") ||
    lower.endsWith(".jsonl") ||
    lower.endsWith(".sqlite") ||
    lower.endsWith(".db")
  ) {
    throw new OpsError(
      "ERR_OPS_INVARIANT",
      "Local filesystem or .json/.jsonl/.sqlite paths are forbidden; use content-addressed R2 keys",
    );
  }
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    const b = bytes[i];
    if (b === undefined) continue;
    out += HEX_CHARS.charAt(b >>> 4) + HEX_CHARS.charAt(b & 0x0f);
  }
  return out;
}

function hmacSha256Bytes(key: Uint8Array | string, data: string): Uint8Array {
  const hasher = new Bun.CryptoHasher("sha256", key);
  hasher.update(data);
  return hasher.digest();
}

function formatAmzDate(epochMs: number): {
  amzDate: string;
  dateStamp: string;
} {
  const d = new Date(epochMs);
  const year = d.getUTCFullYear().toString().padStart(4, "0");
  const month = (d.getUTCMonth() + 1).toString().padStart(2, "0");
  const day = d.getUTCDate().toString().padStart(2, "0");
  const hour = d.getUTCHours().toString().padStart(2, "0");
  const min = d.getUTCMinutes().toString().padStart(2, "0");
  const sec = d.getUTCSeconds().toString().padStart(2, "0");
  const dateStamp = `${year}${month}${day}`;
  return {
    dateStamp,
    amzDate: `${dateStamp}T${hour}${min}${sec}Z`,
  };
}

function encodeRfc3986Segment(segment: string): string {
  return encodeURIComponent(segment).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function buildCanonicalObjectPath(bucket: string, objectKey: string): string {
  const rawSegments = `${bucket}/${objectKey.replace(/^\/+/, "")}`.split("/");
  const encoded: string[] = [];
  for (let i = 0; i < rawSegments.length; i++) {
    const seg = rawSegments[i] ?? "";
    encoded.push(encodeRfc3986Segment(seg));
  }
  return `/${encoded.join("/")}`;
}

/**
 * Executes a SigV4-signed `fetch` request against Cloudflare R2 (`region = "auto"`, `service = "s3"`).
 */
export async function sigV4R2Fetch(
  config: SealedR2Config,
  method: "GET" | "HEAD" | "PUT",
  objectKey: string,
  wallClock: WallClock,
  opts?: {
    readonly body?: Uint8Array;
    readonly extraHeaders?: Record<string, string>;
    readonly timeoutMs?: number;
    readonly fetchImpl?: BoardHydrationFetch;
  },
): Promise<Response> {
  assertRemoteR2ObjectKey(objectKey);

  const nowMs = wallClock.nowMs();
  if (!Number.isFinite(nowMs) || nowMs <= 0) {
    throw new OpsError(
      "ERR_OPS_INVARIANT",
      `Invalid WallClock.nowMs(): ${String(nowMs)}`,
    );
  }

  const body = opts?.body ?? EMPTY_PAYLOAD;
  const payloadHash = sha256Hex(body);
  const { amzDate, dateStamp } = formatAmzDate(nowMs);
  const canonicalUri = buildCanonicalObjectPath(config.bucket, objectKey);
  const targetUrl = `${config.endpointOrigin}${canonicalUri}`;
  const host = new URL(config.endpointOrigin).host;

  const headerPairs: Array<[string, string]> = [
    ["host", host],
    ["x-amz-content-sha256", payloadHash],
    ["x-amz-date", amzDate],
  ];

  const sessionToken = config.getSessionToken();
  if (sessionToken) {
    headerPairs.push(["x-amz-security-token", sessionToken]);
  }

  if (opts?.extraHeaders) {
    const extraKeys = Object.keys(opts.extraHeaders);
    for (let i = 0; i < extraKeys.length; i++) {
      const k = extraKeys[i];
      if (k === undefined) continue;
      const v = opts.extraHeaders[k];
      if (v !== undefined) {
        headerPairs.push([k.toLowerCase().trim(), v.trim()]);
      }
    }
  }

  headerPairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  let canonicalHeaders = "";
  const signedHeaderNames: string[] = [];
  for (let i = 0; i < headerPairs.length; i++) {
    const pair = headerPairs[i];
    if (pair === undefined) continue;
    const [k, v] = pair;
    canonicalHeaders += `${k}:${v}\n`;
    signedHeaderNames.push(k);
  }
  const signedHeaders = signedHeaderNames.join(";");

  const canonicalRequest = [
    method,
    canonicalUri,
    "", // Empty canonical query string
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/auto/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmacSha256Bytes(
    `AWS4${config.getSecretAccessKey()}`,
    dateStamp,
  );
  const kRegion = hmacSha256Bytes(kDate, "auto");
  const kService = hmacSha256Bytes(kRegion, "s3");
  const kSigning = hmacSha256Bytes(kService, "aws4_request");
  const signature = bytesToHex(hmacSha256Bytes(kSigning, stringToSign));

  const outboundHeaders = new Headers();
  for (let i = 0; i < headerPairs.length; i++) {
    const pair = headerPairs[i];
    if (pair === undefined) continue;
    const [k, v] = pair;
    if (k !== "host") {
      outboundHeaders.set(k, v);
    }
  }
  outboundHeaders.set(
    "Authorization",
    `AWS4-HMAC-SHA256 Credential=${config.getAccessKeyId()}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  );

  const doFetch = opts?.fetchImpl ?? fetch;
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return doFetch(targetUrl, {
    method,
    headers: outboundHeaders,
    ...(method === "PUT" ? { body } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

function stripUtf8BomAndGuardHtml(
  bytes: Uint8Array,
  sourceLabel: string,
  status: number,
): Uint8Array {
  const view =
    bytes.byteLength >= 3 &&
    bytes[0] === UTF8_BOM_0 &&
    bytes[1] === UTF8_BOM_1 &&
    bytes[2] === UTF8_BOM_2
      ? bytes.subarray(3)
      : bytes;

  let i = 0;
  while (i < view.byteLength) {
    const b = view[i];
    if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) {
      i++;
    } else {
      break;
    }
  }

  if (i < view.byteLength && view[i] === BYTE_LESS_THAN) {
    throw new OpsError(
      "ERR_OPS_INVARIANT",
      `${sourceLabel} returned HTML body (<) on HTTP ${status} (login trap)`,
    );
  }
  return view;
}

function parseJsonBytesFailClosed(
  bytes: Uint8Array,
  sourceLabel: string,
  status: number,
): unknown {
  const clean = stripUtf8BomAndGuardHtml(bytes, sourceLabel, status);
  if (clean.byteLength === 0) {
    throw new OpsError(
      "ERR_DOD_WIRE_VERSION",
      `${sourceLabel} returned empty payload`,
    );
  }
  try {
    return JSON.parse(textDecoder.decode(clean));
  } catch (error) {
    throw new OpsError(
      "ERR_DOD_WIRE_VERSION",
      `${sourceLabel} returned malformed JSON`,
      { cause: error },
    );
  }
}

function normalizeETagHeader(raw: string | null): string | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  return trimmed.replace(/^W\//i, "");
}

function validateR2BoardManifest(
  raw: unknown,
  nowMs: number,
  maxAgeMs: number,
  maxEntries: number,
): R2BoardManifest {
  if (!isRecord(raw)) {
    throw new OpsError(
      "ERR_DOD_WIRE_VERSION",
      "R2 board manifest must be a JSON object",
    );
  }

  if (raw.schema_version !== 1) {
    throw new OpsError(
      "ERR_DOD_WIRE_VERSION",
      `Unsupported R2 board manifest schema_version=${String(raw.schema_version)}`,
    );
  }
  if (
    typeof raw.generation_u32 !== "number" ||
    !Number.isInteger(raw.generation_u32) ||
    raw.generation_u32 < 1
  ) {
    throw new OpsError(
      "ERR_DOD_WIRE_VERSION",
      "R2 board manifest invalid generation_u32",
    );
  }
  if (
    typeof raw.r2PublishedAtEpochMs !== "number" ||
    !Number.isFinite(raw.r2PublishedAtEpochMs) ||
    raw.r2PublishedAtEpochMs <= 0
  ) {
    throw new OpsError(
      "ERR_DOD_WIRE_VERSION",
      "R2 board manifest invalid r2PublishedAtEpochMs",
    );
  }
  if (
    typeof raw.dataWindowMaxEpochMs !== "number" ||
    !Number.isFinite(raw.dataWindowMaxEpochMs) ||
    raw.dataWindowMaxEpochMs <= 0
  ) {
    throw new OpsError(
      "ERR_DOD_WIRE_VERSION",
      "R2 board manifest invalid dataWindowMaxEpochMs",
    );
  }
  if (raw.poison_bit !== 0) {
    throw new OpsError(
      "ERR_OPS_INVARIANT",
      "R2 board manifest poison_bit !== 0; refusing hydration",
    );
  }
  if (raw.circuit_state !== "CLOSED") {
    throw new OpsError(
      "ERR_OPS_INVARIANT",
      `R2 board manifest circuit_state=${String(raw.circuit_state)} (must be CLOSED)`,
    );
  }
  if (typeof raw.chunkKey !== "string" || !raw.chunkKey.startsWith("chunks/")) {
    throw new OpsError(
      "ERR_DOD_WIRE_VERSION",
      "R2 board manifest chunkKey must reside under chunks/",
    );
  }
  assertRemoteR2ObjectKey(raw.chunkKey);

  if (
    typeof raw.chunkSha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(raw.chunkSha256)
  ) {
    throw new OpsError(
      "ERR_DOD_WIRE_VERSION",
      "R2 board manifest invalid chunkSha256 hex digest",
    );
  }
  if (
    typeof raw.entryCount !== "number" ||
    !Number.isInteger(raw.entryCount) ||
    raw.entryCount < 0 ||
    raw.entryCount > maxEntries
  ) {
    throw new OpsError(
      "ERR_OPS_QUEUE_FULL",
      `R2 board manifest entryCount=${String(raw.entryCount)} exceeds maxEntries (${maxEntries})`,
    );
  }

  const ageMs = nowMs - raw.r2PublishedAtEpochMs;
  if (ageMs > maxAgeMs) {
    throw new OpsError(
      "ERR_OPS_INVARIANT",
      `R2 board manifest stale: ageMs=${Math.round(ageMs)} > maxAgeMs=${maxAgeMs}`,
    );
  }

  return {
    schema_version: 1,
    generation_u32: raw.generation_u32,
    r2PublishedAtEpochMs: raw.r2PublishedAtEpochMs,
    dataWindowMaxEpochMs: raw.dataWindowMaxEpochMs,
    poison_bit: 0,
    circuit_state: "CLOSED",
    chunkKey: raw.chunkKey,
    chunkSha256: raw.chunkSha256,
    entryCount: raw.entryCount,
  };
}

function parseValidatedBoardEntries(
  rawList: unknown,
  maxEntries: number,
  sourceLabel: string,
): BoardMatchupEntry[] {
  if (!Array.isArray(rawList)) {
    throw new OpsError(
      "ERR_DOD_WIRE_VERSION",
      `${sourceLabel} entries payload must be an array`,
    );
  }
  if (rawList.length > maxEntries) {
    throw new OpsError(
      "ERR_OPS_QUEUE_FULL",
      `${sourceLabel} entry count (${rawList.length}) exceeds maxEntries (${maxEntries})`,
    );
  }

  const out: BoardMatchupEntry[] = [];
  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i];
    if (!isRecord(item)) {
      throw new OpsError(
        "ERR_DOD_WIRE_VERSION",
        `${sourceLabel}[${i}] must be a JSON object`,
      );
    }
    const awayTeam =
      typeof item.awayTeam === "string" ? item.awayTeam.trim() : "";
    const homeTeam =
      typeof item.homeTeam === "string" ? item.homeTeam.trim() : "";
    if (awayTeam.length === 0 || homeTeam.length === 0) {
      throw new OpsError(
        "ERR_DOD_WIRE_VERSION",
        `${sourceLabel}[${i}] requires non-empty awayTeam and homeTeam`,
      );
    }

    const awayRot =
      item.awayRot !== undefined && item.awayRot !== null
        ? normalizeBoardRotation(item.awayRot)
        : null;
    const homeRot =
      item.homeRot !== undefined && item.homeRot !== null
        ? normalizeBoardRotation(item.homeRot)
        : null;

    if (
      item.awayRot !== undefined &&
      item.awayRot !== null &&
      awayRot === null
    ) {
      throw new OpsError(
        "ERR_DOD_WIRE_VERSION",
        `${sourceLabel}[${i}] invalid awayRot`,
      );
    }
    if (
      item.homeRot !== undefined &&
      item.homeRot !== null &&
      homeRot === null
    ) {
      throw new OpsError(
        "ERR_DOD_WIRE_VERSION",
        `${sourceLabel}[${i}] invalid homeRot`,
      );
    }

    const subSport =
      typeof item.subSport === "string" ? item.subSport.trim() : "";
    out.push({
      awayTeam,
      homeTeam,
      ...(awayRot === null ? {} : { awayRot }),
      ...(homeRot === null ? {} : { homeRot }),
      ...(subSport.length === 0 ? {} : { subSport }),
    });
  }
  return out;
}

function readFirstNonEmptyString(
  row: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (key === undefined) continue;
    const val = row[key];
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return undefined;
}

function readFirstValidRot(
  row: Record<string, unknown>,
  keys: readonly string[],
): number | undefined {
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (key === undefined) continue;
    const val = row[key];
    if (val === undefined || val === null || val === "") continue;
    const rot = normalizeBoardRotation(val);
    if (rot !== null) return rot;
  }
  return undefined;
}

/**
 * Extracts validated `BoardMatchupEntry` records from live `POST /cloud/api/Manager/getPending` rows
 * without mutating `MatchupBoardIndex` until all rows pass validation.
 *
 * Enforces `assertEndpointContract(contract, DOMAIN_FANTASY_402, "operational_exposure")`
 * and pinned `endpointId === "F402_MANAGER_PENDING"` BEFORE inspecting `rows`.
 */
export function extractBoardEntriesFromManagerPending(
  contract: EndpointContractSpec,
  rows: readonly unknown[],
  maxRows: number = DEFAULT_MAX_PENDING_ROWS,
): BoardMatchupEntry[] {
  assertEndpointContract(contract, DOMAIN_FANTASY_402, "operational_exposure");
  if (contract.endpointId !== "F402_MANAGER_PENDING") {
    throw new OpsError(
      "ERR_OPS_INVARIANT",
      `Expected endpointId=F402_MANAGER_PENDING, got ${String(contract.endpointId)}`,
    );
  }

  if (!Array.isArray(rows)) {
    throw new OpsError(
      "ERR_DOD_WIRE_VERSION",
      "Manager/getPending rows must be an array",
    );
  }
  if (rows.length > maxRows) {
    throw new OpsError(
      "ERR_OPS_QUEUE_FULL",
      `Manager/getPending row count (${rows.length}) exceeds maxRows (${maxRows})`,
    );
  }

  const staged: BoardMatchupEntry[] = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!isRecord(row)) {
      throw new OpsError(
        "ERR_DOD_WIRE_VERSION",
        `Manager/getPending[${i}] must be an object`,
      );
    }

    // Skip Contest/Casino/Virtual rows cleanly (vol = 0)
    const wagerType = readFirstNonEmptyString(
      row,
      PENDING_WAGER_TYPE_KEYS,
    )?.toUpperCase();
    const sport = readFirstNonEmptyString(
      row,
      PENDING_SPORT_KEYS,
    )?.toUpperCase();
    if (
      wagerType === "C" ||
      wagerType === "A" ||
      sport === "CASINO" ||
      sport === "VIRTUAL"
    ) {
      continue;
    }

    const selectionRaw = readFirstNonEmptyString(row, PENDING_SELECTION_KEYS);
    const parsedSel =
      selectionRaw !== undefined ? parseF402SelectionField(selectionRaw) : null;
    const subSport =
      parsedSel?.subSport ??
      readFirstNonEmptyString(row, PENDING_SUBSPORT_KEYS);
    const selRot =
      parsedSel !== null
        ? (normalizeBoardRotation(parsedSel.rotNum) ?? undefined)
        : undefined;

    // Path A: Structured Team1 / Team2 fields + Team1RotNum / Team2RotNum
    const awayTeamStructured = readFirstNonEmptyString(
      row,
      PENDING_AWAY_TEAM_KEYS,
    );
    const homeTeamStructured = readFirstNonEmptyString(
      row,
      PENDING_HOME_TEAM_KEYS,
    );
    if (awayTeamStructured !== undefined && homeTeamStructured !== undefined) {
      const awayRot = readFirstValidRot(row, PENDING_AWAY_ROT_KEYS) ?? selRot;
      const homeRot = readFirstValidRot(row, PENDING_HOME_ROT_KEYS);

      staged.push({
        awayTeam: awayTeamStructured,
        homeTeam: homeTeamStructured,
        ...(awayRot === undefined ? {} : { awayRot }),
        ...(homeRot === undefined ? {} : { homeRot }),
        ...(subSport === undefined ? {} : { subSport }),
      });
      continue;
    }

    // Path B: Expanded F402 Game ("Away / Home") + Selection ("NFL - 123 Game Spread")
    const gameRaw = readFirstNonEmptyString(row, PENDING_GAME_KEYS);
    if (gameRaw !== undefined) {
      const slashTeams = gameRaw.split(" / ");
      if (slashTeams.length === 2) {
        const awayTeam = slashTeams[0]?.trim() ?? "";
        const homeTeam = slashTeams[1]?.trim() ?? "";
        if (awayTeam.length > 0 && homeTeam.length > 0) {
          const awayRot =
            selRot ?? readFirstValidRot(row, PENDING_AWAY_ROT_KEYS);
          const homeRot = readFirstValidRot(row, PENDING_HOME_ROT_KEYS);

          staged.push({
            awayTeam,
            homeTeam,
            ...(awayRot === undefined ? {} : { awayRot }),
            ...(homeRot === undefined ? {} : { homeRot }),
            ...(subSport === undefined ? {} : { subSport }),
          });
        }
      }
    }
  }

  return staged;
}

/**
 * Hydrates `MatchupBoardIndex` from Cloudflare R2 (`manifests/board-matchups/latest` +
 * `chunks/<sha256>.bin`) via SigV4 `fetch` with ETag short-circuit (`HTTP 304`),
 * freshness gating, and SHA-256 content verification.
 */
export async function hydrateBoardFromR2Snapshot(
  config: SealedR2Config,
  currentBoard: MatchupBoardIndex,
  wallClock: WallClock,
  monoClock: MonotonicClock,
  opts?: HydrateBoardFromR2Options,
): Promise<BoardHydrationResult> {
  const startNs = monoClock.nowNs();
  const manifestKey = opts?.manifestKey ?? DEFAULT_MANIFEST_KEY;
  const maxAgeMs = opts?.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const maxEntries = opts?.maxEntries ?? DEFAULT_MAX_R2_ENTRIES;
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const extraHeaders: Record<string, string> = {
    "accept-encoding": "identity",
  };
  if (opts?.prevETag) {
    extraHeaders["if-none-match"] = opts.prevETag;
  }

  const manifestResp = await sigV4R2Fetch(
    config,
    "GET",
    manifestKey,
    wallClock,
    {
      extraHeaders,
      timeoutMs,
      ...(opts?.fetchImpl === undefined ? {} : { fetchImpl: opts.fetchImpl }),
    },
  );

  if (manifestResp.status === 304) {
    return {
      boardIndex: currentBoard,
      unchanged: true,
      eTag:
        normalizeETagHeader(manifestResp.headers.get("etag")) ??
        normalizeETagHeader(opts?.prevETag ?? null),
      generationU32: 0,
      r2PublishedAtEpochMs: 0,
      dataWindowMaxEpochMs: 0,
      r2EntryCount: 0,
      pendingOverlayCount: 0,
      elapsedNs: monoClock.nowNs() - startNs,
    };
  }

  if (manifestResp.status < 200 || manifestResp.status >= 300) {
    throw new OpsError(
      "ERR_OPS_INVARIANT",
      `R2 manifest GET ${manifestKey} failed with HTTP ${manifestResp.status}`,
    );
  }

  const contentType = manifestResp.headers.get("content-type") ?? "";
  if (contentType.toLowerCase().includes("text/html")) {
    throw new OpsError(
      "ERR_OPS_INVARIANT",
      `R2 manifest ${manifestKey} returned HTML Content-Type (login/proxy trap)`,
    );
  }

  const manifestBytes = await manifestResp.bytes();
  const manifestRaw = parseJsonBytesFailClosed(
    manifestBytes,
    manifestKey,
    manifestResp.status,
  );
  const nowMs = wallClock.nowMs();
  const manifest = validateR2BoardManifest(
    manifestRaw,
    nowMs,
    maxAgeMs,
    maxEntries,
  );
  const eTag = normalizeETagHeader(manifestResp.headers.get("etag"));

  // Fetch content-addressed chunk and verify SHA-256 digest before parsing
  const chunkResp = await sigV4R2Fetch(
    config,
    "GET",
    manifest.chunkKey,
    wallClock,
    {
      extraHeaders: { "accept-encoding": "identity" },
      timeoutMs,
      ...(opts?.fetchImpl === undefined ? {} : { fetchImpl: opts.fetchImpl }),
    },
  );

  if (chunkResp.status < 200 || chunkResp.status >= 300) {
    throw new OpsError(
      "ERR_OPS_INVARIANT",
      `R2 chunk GET ${manifest.chunkKey} failed with HTTP ${chunkResp.status}`,
    );
  }

  const chunkBytes = await chunkResp.bytes();
  const actualSha256 = sha256Hex(chunkBytes);
  if (actualSha256 !== manifest.chunkSha256) {
    throw new OpsError(
      "ERR_DOD_WIRE_VERSION",
      `R2 chunk SHA-256 mismatch for ${manifest.chunkKey}: expected ${manifest.chunkSha256}, got ${actualSha256}`,
    );
  }

  const parsedChunk = parseJsonBytesFailClosed(
    chunkBytes,
    manifest.chunkKey,
    chunkResp.status,
  );
  const rawEntries =
    isRecord(parsedChunk) && Array.isArray(parsedChunk.entries)
      ? parsedChunk.entries
      : parsedChunk;

  const validatedEntries = parseValidatedBoardEntries(
    rawEntries,
    maxEntries,
    manifest.chunkKey,
  );
  if (validatedEntries.length !== manifest.entryCount) {
    throw new OpsError(
      "ERR_DOD_WIRE_VERSION",
      `R2 chunk entry count (${validatedEntries.length}) !== manifest.entryCount (${manifest.entryCount})`,
    );
  }

  // Stage into a fresh standby MatchupBoardIndex so readers never observe a partial state
  const nextBoard = new MatchupBoardIndex();
  let registered = 0;
  for (let i = 0; i < validatedEntries.length; i++) {
    const entry = validatedEntries[i];
    if (entry !== undefined && nextBoard.upsert(entry) !== null) {
      registered++;
    }
  }

  return {
    boardIndex: nextBoard,
    unchanged: false,
    eTag,
    generationU32: manifest.generation_u32,
    r2PublishedAtEpochMs: manifest.r2PublishedAtEpochMs,
    dataWindowMaxEpochMs: manifest.dataWindowMaxEpochMs,
    r2EntryCount: registered,
    pendingOverlayCount: 0,
    elapsedNs: monoClock.nowNs() - startNs,
  };
}

/**
 * Full dual-source atomic hydration:
 * 1. Validates `pendingContract` (`F402_MANAGER_PENDING`, `DOMAIN_FANTASY_402`, `operational_exposure`)
 *    and stages live `Manager/getPending` matchups.
 * 2. Hydrates baseline board from R2 (`manifests/board-matchups/latest`) via SigV4 `fetch`.
 * 3. Overlays live `Manager/getPending` matchups onto the standby `MatchupBoardIndex` and returns
 *    the atomically populated instance.
 */
export async function hydrateMatchupBoardIndex(
  config: SealedR2Config,
  currentBoard: MatchupBoardIndex,
  wallClock: WallClock,
  monoClock: MonotonicClock,
  opts: HydrateBoardCombinedOptions,
): Promise<BoardHydrationResult> {
  const startNs = monoClock.nowNs();

  // 1. Validate Manager/getPending contract and extract staged entries BEFORE network I/O
  const pendingEntries = extractBoardEntriesFromManagerPending(
    opts.pendingContract,
    opts.pendingRows,
    opts.maxPendingRows ?? DEFAULT_MAX_PENDING_ROWS,
  );

  // 2. Hydrate R2 baseline board
  const r2Result = await hydrateBoardFromR2Snapshot(
    config,
    currentBoard,
    wallClock,
    monoClock,
    opts,
  );

  // If R2 ETag matched (304) and there are no live pending overlays, reuse currentBoard untouched
  if (r2Result.unchanged && pendingEntries.length === 0) {
    return {
      ...r2Result,
      elapsedNs: monoClock.nowNs() - startNs,
    };
  }

  // 3. Overlay live Manager/getPending entries onto the hydrated board
  const targetBoard = r2Result.boardIndex;
  let overlaid = 0;
  for (let i = 0; i < pendingEntries.length; i++) {
    const entry = pendingEntries[i];
    if (entry !== undefined && targetBoard.upsert(entry) !== null) {
      overlaid++;
    }
  }

  return {
    boardIndex: targetBoard,
    unchanged: r2Result.unchanged,
    eTag: r2Result.eTag,
    generationU32: r2Result.generationU32,
    r2PublishedAtEpochMs: r2Result.r2PublishedAtEpochMs,
    dataWindowMaxEpochMs: r2Result.dataWindowMaxEpochMs,
    r2EntryCount: r2Result.r2EntryCount,
    pendingOverlayCount: overlaid,
    elapsedNs: monoClock.nowNs() - startNs,
  };
}
