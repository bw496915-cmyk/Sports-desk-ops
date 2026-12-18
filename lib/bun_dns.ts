/**
 * @file lib/bun_dns.ts
 * @description Bun Native DNS Runtime & Cache Optimization Engine (Bun v1.4+).
 *
 * Implements:
 *  - DNS Prefetching for SportsDesk & Fantasy402 critical network hosts
 *  - Resolver Backend Selection ("c-ares" | "system" | "getaddrinfo" | "libc")
 *  - Real-time DNS Cache Telemetry via Bun's native dns.getCacheStats()
 *  - Zero-latency connection warming for Telegram bot, Cloudflare R2, and Portal APIs
 *
 * @see https://bun.com/docs/runtime/networking/dns
 */

import { dns } from "bun";
import { isIP } from "node:net";

export type DnsResolverBackend = "c-ares" | "system" | "getaddrinfo" | "libc";

/** Bun's documented DNS cache capacity; getCacheStats() exposes size but not the cap. */
export const BUN_DNS_CACHE_CAPACITY = 256 as const;

/** Numeric lookup-hint constants documented under `Bun.dns`. */
export const BUN_DNS_CONSTANTS = ["ADDRCONFIG", "ALL", "V4MAPPED"] as const;

/** Methods documented under `Bun.dns` (`https://bun.sh/reference/bun/dns`). */
export const BUN_DNS_METHODS = [
  "getCacheStats",
  "getServers",
  "lookup",
  "lookupService",
  "prefetch",
  "resolve",
  "resolveAny",
  "resolveCaa",
  "resolveCname",
  "resolveMx",
  "resolveNaptr",
  "resolveNs",
  "resolvePtr",
  "resolveSoa",
  "resolveSrv",
  "resolveTlsa",
  "resolveTxt",
  "reverse",
  "setServers",
] as const;

/** All 22 members documented under `Bun.dns` (3 constants + 19 methods). */
export const BUN_DNS_MEMBERS = [
  ...BUN_DNS_CONSTANTS,
  ...BUN_DNS_METHODS,
] as const;

export type BunDnsConstant = (typeof BUN_DNS_CONSTANTS)[number];
export type BunDnsMethod = (typeof BUN_DNS_METHODS)[number];
export type BunDnsMember = (typeof BUN_DNS_MEMBERS)[number];

export type DnsContractErrorCode =
  | "ERR_DNS_METHOD_UNAVAILABLE"
  | "ERR_DNS_INVALID_SERVER"
  | "ERR_DNS_INVALID_PORT"
  | "ERR_DNS_INVALID_ADDRESS";

/** Typed fail-closed error for Bun.dns wrapper guards. */
export class DnsContractError extends Error {
  public readonly code: DnsContractErrorCode;

  constructor(code: DnsContractErrorCode, message: string) {
    super(message);
    this.name = "DnsContractError";
    this.code = code;
  }
}

export interface BunDnsCapabilities {
  readonly availableConstants: readonly BunDnsConstant[];
  readonly missingConstants: readonly BunDnsConstant[];
  readonly availableMethods: readonly BunDnsMethod[];
  readonly missingMethods: readonly BunDnsMethod[];
}

export interface DnsLookupHints {
  readonly ADDRCONFIG: number | null;
  readonly ALL: number | null;
  readonly V4MAPPED: number | null;
}

export interface DnsMxRecord {
  readonly exchange: string;
  readonly priority: number;
}

export interface DnsSoaRecord {
  readonly nsname: string;
  readonly hostmaster: string;
  readonly serial: number;
  readonly refresh: number;
  readonly retry: number;
  readonly expire: number;
  readonly minttl: number;
}

export interface DnsSrvRecord {
  readonly name: string;
  readonly port: number;
  readonly priority: number;
  readonly weight: number;
}

export interface DnsNaptrRecord {
  readonly flags: string;
  readonly service: string;
  readonly regexp: string;
  readonly replacement: string;
  readonly order: number;
  readonly preference: number;
}

export interface DnsCaaRecord {
  readonly critical: number;
  readonly issue?: string;
  readonly issuewild?: string;
  readonly iodef?: string;
  readonly contactemail?: string;
  readonly contactphone?: string;
}

export interface DnsTlsaRecord {
  readonly usage: number;
  readonly selector: number;
  readonly matchingType: number;
  readonly certificate: ArrayBuffer | Uint8Array | string;
}

export interface DnsServiceEntry {
  readonly hostname: string;
  readonly service: string;
}

/**
 * Probes the live `Bun.dns` runtime object honestly via `typeof` checks.
 * Bun `1.2.14` omits `resolveTlsa` while exposing the other 21 members.
 */
export function probeBunDnsCapabilities(
  target: object = dns,
): BunDnsCapabilities {
  const availableConstants: BunDnsConstant[] = [];
  const missingConstants: BunDnsConstant[] = [];
  for (const name of BUN_DNS_CONSTANTS) {
    if (typeof Reflect.get(target, name) === "number") {
      availableConstants.push(name);
    } else {
      missingConstants.push(name);
    }
  }
  const availableMethods: BunDnsMethod[] = [];
  const missingMethods: BunDnsMethod[] = [];
  for (const name of BUN_DNS_METHODS) {
    if (typeof Reflect.get(target, name) === "function") {
      availableMethods.push(name);
    } else {
      missingMethods.push(name);
    }
  }
  return {
    availableConstants,
    missingConstants,
    availableMethods,
    missingMethods,
  };
}

/** Reads `ADDRCONFIG`, `ALL`, and `V4MAPPED` flags directly from `Bun.dns`. */
export function getDnsLookupHints(target: object = dns): DnsLookupHints {
  const readNum = (name: BunDnsConstant): number | null => {
    const val: unknown = Reflect.get(target, name);
    return typeof val === "number" && Number.isInteger(val) ? val : null;
  };
  return {
    ADDRCONFIG: readNum("ADDRCONFIG"),
    ALL: readNum("ALL"),
    V4MAPPED: readNum("V4MAPPED"),
  };
}

/**
 * Normalizes address responses from `Bun.dns.resolve(host, "A" | "AAAA")`
 * (`{ address, ttl }[]`), `string[]`, or Bun 1.2's single `{ address }` object.
 */
export function extractDnsAddresses(raw: unknown): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (value: unknown): void => {
    if (typeof value === "string" && value.length > 0 && !seen.has(value)) {
      seen.add(value);
      out.push(value);
    } else if (value && typeof value === "object" && "address" in value) {
      const addr = (value as { address?: unknown }).address;
      if (typeof addr === "string" && addr.length > 0 && !seen.has(addr)) {
        seen.add(addr);
        out.push(addr);
      }
    }
  };
  if (Array.isArray(raw)) {
    for (const item of raw) push(item);
  } else {
    push(raw);
  }
  return out;
}

function requireDnsMethod<TArgs extends readonly unknown[], TResult>(
  name: BunDnsMethod,
  target: object = dns,
): (...args: TArgs) => TResult {
  const candidate: unknown = Reflect.get(target, name);
  if (typeof candidate !== "function") {
    throw new DnsContractError(
      "ERR_DNS_METHOD_UNAVAILABLE",
      `Bun.dns.${name} is not available in this runtime (Bun ${Bun.version}).`,
    );
  }
  return (...args: TArgs) =>
    (candidate as (...inner: TArgs) => TResult).apply(target, args);
}

function isValidServerLiteral(entry: string): boolean {
  const trimmed = entry.trim();
  if (!trimmed) return false;
  if (isIP(trimmed) !== 0) return true;
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx <= 1) return false;
    const ipPart = trimmed.slice(1, closeIdx);
    const rest = trimmed.slice(closeIdx + 1);
    if (isIP(ipPart) !== 6) return false;
    if (rest.length === 0) return true;
    if (!rest.startsWith(":")) return false;
    const port = Number(rest.slice(1));
    return Number.isInteger(port) && port >= 1 && port <= 65535;
  }
  const colonIdx = trimmed.lastIndexOf(":");
  if (colonIdx > 0 && trimmed.indexOf(":") === colonIdx) {
    const ipPart = trimmed.slice(0, colonIdx);
    const port = Number(trimmed.slice(colonIdx + 1));
    return (
      isIP(ipPart) === 4 && Number.isInteger(port) && port >= 1 && port <= 65535
    );
  }
  return false;
}

/** Returns configured DNS resolver servers from `Bun.dns.getServers()`. */
export function getDnsServers(target: object = dns): string[] {
  return requireDnsMethod<[], string[]>("getServers", target)();
}

/**
 * Replaces DNS resolver servers via `Bun.dns.setServers()`, rejecting empty
 * lists or non-IP server literals before mutating process-wide resolver state.
 */
export function setDnsServers(
  servers: readonly string[],
  target: object = dns,
): void {
  if (!Array.isArray(servers) || servers.length === 0) {
    throw new DnsContractError(
      "ERR_DNS_INVALID_SERVER",
      "setDnsServers requires at least one valid IP address literal.",
    );
  }
  for (const server of servers) {
    if (typeof server !== "string" || !isValidServerLiteral(server)) {
      throw new DnsContractError(
        "ERR_DNS_INVALID_SERVER",
        `Invalid DNS server address literal: ${String(server)}`,
      );
    }
  }
  requireDnsMethod<[string[]], void>("setServers", target)(
    servers.map((s) => s.trim()),
  );
}

/** Resolves an IP literal + port to hostname and service name via `Bun.dns.lookupService()`. */
export async function lookupDnsService(
  address: string,
  port: number,
  target: object = dns,
): Promise<DnsServiceEntry> {
  if (isIP(address) === 0) {
    throw new DnsContractError(
      "ERR_DNS_INVALID_ADDRESS",
      `lookupDnsService requires a valid IP literal, received: ${address}`,
    );
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new DnsContractError(
      "ERR_DNS_INVALID_PORT",
      `lookupDnsService port must be an integer in 0..65535, received: ${String(port)}`,
    );
  }
  const raw = await requireDnsMethod<
    [string, number],
    Promise<readonly [string, string] | DnsServiceEntry>
  >("lookupService", target)(address, port);
  if (Array.isArray(raw)) {
    return { hostname: String(raw[0] ?? ""), service: String(raw[1] ?? "") };
  }
  const obj = raw as DnsServiceEntry;
  return {
    hostname: String(obj.hostname ?? ""),
    service: String(obj.service ?? ""),
  };
}

/** Reverse DNS lookup via native `Bun.dns.reverse()`. */
export async function resolveReverse(
  ipAddress: string,
  target: object = dns,
): Promise<string[]> {
  if (isIP(ipAddress) === 0) {
    throw new DnsContractError(
      "ERR_DNS_INVALID_ADDRESS",
      `resolveReverse requires a valid IP literal, received: ${ipAddress}`,
    );
  }
  return await requireDnsMethod<[string], Promise<string[]>>(
    "reverse",
    target,
  )(ipAddress);
}

/** Generic DNS record query via native `Bun.dns.resolve()`. */
export async function resolveDns(
  hostname: string,
  rrtype?: string,
  target: object = dns,
): Promise<unknown> {
  const fn = requireDnsMethod<[string, string?], Promise<unknown>>(
    "resolve",
    target,
  );
  return rrtype === undefined ? await fn(hostname) : await fn(hostname, rrtype);
}

export async function resolveDnsAny(
  hostname: string,
  target: object = dns,
): Promise<unknown[]> {
  return await requireDnsMethod<[string], Promise<unknown[]>>(
    "resolveAny",
    target,
  )(hostname);
}

export async function resolveDnsCaa(
  hostname: string,
  target: object = dns,
): Promise<DnsCaaRecord[]> {
  return await requireDnsMethod<[string], Promise<DnsCaaRecord[]>>(
    "resolveCaa",
    target,
  )(hostname);
}

export async function resolveDnsCname(
  hostname: string,
  target: object = dns,
): Promise<string[]> {
  return await requireDnsMethod<[string], Promise<string[]>>(
    "resolveCname",
    target,
  )(hostname);
}

export async function resolveDnsMx(
  hostname: string,
  target: object = dns,
): Promise<DnsMxRecord[]> {
  return await requireDnsMethod<[string], Promise<DnsMxRecord[]>>(
    "resolveMx",
    target,
  )(hostname);
}

export async function resolveDnsNaptr(
  hostname: string,
  target: object = dns,
): Promise<DnsNaptrRecord[]> {
  return await requireDnsMethod<[string], Promise<DnsNaptrRecord[]>>(
    "resolveNaptr",
    target,
  )(hostname);
}

export async function resolveDnsNs(
  hostname: string,
  target: object = dns,
): Promise<string[]> {
  return await requireDnsMethod<[string], Promise<string[]>>(
    "resolveNs",
    target,
  )(hostname);
}

export async function resolveDnsPtr(
  hostname: string,
  target: object = dns,
): Promise<string[]> {
  return await requireDnsMethod<[string], Promise<string[]>>(
    "resolvePtr",
    target,
  )(hostname);
}

export async function resolveDnsSoa(
  hostname: string,
  target: object = dns,
): Promise<DnsSoaRecord> {
  return await requireDnsMethod<[string], Promise<DnsSoaRecord>>(
    "resolveSoa",
    target,
  )(hostname);
}

export async function resolveDnsSrv(
  hostname: string,
  target: object = dns,
): Promise<DnsSrvRecord[]> {
  return await requireDnsMethod<[string], Promise<DnsSrvRecord[]>>(
    "resolveSrv",
    target,
  )(hostname);
}

export async function resolveDnsTlsa(
  hostname: string,
  target: object = dns,
): Promise<DnsTlsaRecord[]> {
  return await requireDnsMethod<[string], Promise<DnsTlsaRecord[]>>(
    "resolveTlsa",
    target,
  )(hostname);
}

export async function resolveDnsTxt(
  hostname: string,
  target: object = dns,
): Promise<string[][]> {
  return await requireDnsMethod<[string], Promise<string[][]>>(
    "resolveTxt",
    target,
  )(hostname);
}

export interface HostTarget {
  readonly hostname: string;
  readonly port: number;
  readonly serviceName: string;
}

/**
 * Mission-critical SportsDesk network targets for DNS prefetching.
 */
export const SPORTSDESK_CORE_HOSTS: readonly HostTarget[] = [
  {
    hostname: "fantasy402.com",
    port: 443,
    serviceName: "Fantasy402 Manager Portal",
  },
  {
    hostname: "pub-d061f943df0e4477ba7ff200721eddb1.r2.dev",
    port: 443,
    serviceName: "Cloudflare R2 Public Gateway",
  },
  {
    hostname: "api.telegram.org",
    port: 443,
    serviceName: "Telegram Bot API (@DeskByOps_bot)",
  },
  {
    hostname: "desk.bookdeskops.com",
    port: 443,
    serviceName: "SportsDesk VPS & Manager Desk",
  },
  {
    hostname: "clob.polymarket.com",
    port: 443,
    serviceName: "Polymarket CLOB Trading API",
  },
  {
    hostname: "gamma-api.polymarket.com",
    port: 443,
    serviceName: "Polymarket Gamma Markets API",
  },
] as const;

export interface DnsCacheTelemetry {
  readonly cacheHitsCompleted: number;
  readonly cacheHitsInflight: number;
  readonly cacheMisses: number;
  readonly size: number;
  readonly errors: number;
  readonly totalCount: number;
  /** (completed + inflight hits) / totalCount; totalCount includes every request. */
  readonly hitRatePercent: number;
  readonly cacheHitsTotal: number;
  /** Completed + inflight hits + misses; excludes unclassified prefetch requests. */
  readonly classifiedRequests: number;
  readonly unclassifiedRequests: number;
  /** Hits / classifiedRequests; the cache-efficiency rate. */
  readonly cacheHitRatePercent: number;
  readonly defaultTtlSeconds: number;
}

/**
 * Prefetches DNS entries across all core SportsDesk external services to warm
 * Bun's DNS cache before operational HTTP requests.
 */
export function prefetchSportsDeskEndpoints(
  hosts: readonly HostTarget[] = SPORTSDESK_CORE_HOSTS,
): number {
  let count = 0;
  for (const target of hosts) {
    try {
      dns.prefetch(target.hostname, target.port);
      count++;
    } catch {
      // ignore: DNS prefetch is best-effort startup warmup
    }
  }
  return count;
}

export interface NetworkWarmth {
  /** DNS entries the prefetch pass attempted. */
  readonly dnsPrefetched: number;
  /** Origins the fetch pool was preconnected to. */
  readonly preconnected: number;
}

function preconnectOrigin(origin: string): void {
  fetch.preconnect(origin);
}

function originFor(target: HostTarget): string {
  return target.port === 443
    ? `https://${target.hostname}`
    : `https://${target.hostname}:${target.port}`;
}

/**
 * Warms the fetch connection pool for the core hosts: one TCP + TLS handshake per origin, which
 * the first real `fetch` then reuses. DNS prefetch alone only resolves names; it does not open the
 * sockets, so a cold first request still pays the handshake.
 */
export function preconnectSportsDeskEndpoints(
  hosts: readonly HostTarget[] = SPORTSDESK_CORE_HOSTS,
  preconnect: (origin: string) => void = preconnectOrigin,
): number {
  let count = 0;
  for (const target of hosts) {
    try {
      preconnect(originFor(target));
      count++;
    } catch {
      // ignore: preconnect is best-effort warmup; offline hosts must not fail startup
    }
  }
  return count;
}

/**
 * Warms both layers the desk's long-lived processes need: Bun's DNS cache (name resolution) and
 * the fetch connection pool (TCP/TLS reuse). Short-lived capture scripts only need the former.
 */
export function warmSportsDeskNetwork(
  hosts: readonly HostTarget[] = SPORTSDESK_CORE_HOSTS,
  options: { readonly preconnect?: (origin: string) => void } = {},
): NetworkWarmth {
  return {
    dnsPrefetched: prefetchSportsDeskEndpoints(hosts),
    preconnected: preconnectSportsDeskEndpoints(
      hosts,
      options.preconnect ?? preconnectOrigin,
    ),
  };
}

export type DnsCacheStats = ReturnType<typeof dns.getCacheStats>;

/**
 * Resolves the configured DNS cache TTL. Bun documents 30s as the default;
 * non-positive or invalid values fall back to it (a negative TTL is invalid).
 */
export function resolveDnsTtlSeconds(
  raw: string | undefined = Bun.env.BUN_CONFIG_DNS_TIME_TO_LIVE_SECONDS,
): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return 30;
  return Math.max(1, Math.floor(parsed));
}

/**
 * Pure telemetry calculation. `totalCount` is every connection request, the
 * documented denominator; completed and inflight cache hits both count as hits.
 */
export function computeDnsTelemetry(
  stats: DnsCacheStats,
  defaultTtlSeconds = resolveDnsTtlSeconds(),
): DnsCacheTelemetry {
  const hits = stats.cacheHitsCompleted + stats.cacheHitsInflight;
  const classifiedRequests = hits + stats.cacheMisses;
  const unclassifiedRequests = Math.max(
    0,
    stats.totalCount - classifiedRequests,
  );
  const hitRatePercent =
    stats.totalCount > 0
      ? Math.round((hits / stats.totalCount) * 1000) / 10
      : 0.0;
  const cacheHitRatePercent =
    classifiedRequests > 0
      ? Math.round((hits / classifiedRequests) * 1000) / 10
      : 0.0;
  return {
    cacheHitsCompleted: stats.cacheHitsCompleted,
    cacheHitsInflight: stats.cacheHitsInflight,
    cacheMisses: stats.cacheMisses,
    size: stats.size,
    errors: stats.errors,
    totalCount: stats.totalCount,
    hitRatePercent,
    cacheHitsTotal: hits,
    classifiedRequests,
    unclassifiedRequests,
    cacheHitRatePercent,
    defaultTtlSeconds,
  };
}

/**
 * Captures real-time DNS cache statistics from Bun's native networking subsystem.
 */
export function getDnsTelemetry(): DnsCacheTelemetry {
  return computeDnsTelemetry(dns.getCacheStats());
}

export interface DnsLookupRecord {
  readonly address: string;
  readonly family: 4 | 6 | number;
  readonly ttl?: number;
}

export interface ResolverLatencyMetric {
  readonly backend: DnsResolverBackend;
  readonly samplesMs: readonly number[];
  readonly minMs: number;
  readonly maxMs: number;
  readonly meanMs: number;
  readonly p50Ms: number;
  readonly p99Ms: number;
  readonly addresses: readonly string[];
}

export interface ResolverBenchmarkResult {
  readonly hostname: string;
  readonly timestamp: string;
  readonly metrics: readonly ResolverLatencyMetric[];
  readonly fastestBackend: DnsResolverBackend;
  readonly speedupFactor: number;
}

export interface ReverseDnsClassification {
  readonly ipAddress: string;
  readonly hostnames: readonly string[];
  readonly primaryHostname: string | null;
  readonly isDatacenterOrCloud: boolean;
  readonly isVpnOrProxySuspicious: boolean;
  readonly organization: string;
}

export interface DnsRecordSet {
  readonly hostname: string;
  readonly aRecords: readonly string[];
  readonly aaaaRecords: readonly string[];
  readonly mxRecords: ReadonlyArray<{ exchange: string; priority: number }>;
  readonly txtRecords: readonly string[][];
  readonly cnameRecords: readonly string[];
  readonly timestamp: string;
}

/**
 * Resolves a hostname using an explicit Bun DNS resolver backend.
 * Default on macOS/Windows is "system"; on Linux default is "c-ares".
 */
export async function lookupHost(
  hostname: string,
  backend: DnsResolverBackend = "system",
): Promise<readonly DnsLookupRecord[]> {
  try {
    const records = await dns.lookup(hostname, { backend });
    return records;
  } catch (err) {
    throw new Error(
      `DNS lookup failed for ${hostname} using backend ${backend}: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
}

/**
 * Resolves the primary IP address for a host using Bun's native dns.lookup().
 *
 * @example
 * ```ts
 * const [{ address }] = await dns.lookup("example.com", { backend: "system" });
 * ```
 */
export async function resolvePrimaryAddress(
  hostname: string,
  backend: DnsResolverBackend = "system",
): Promise<string | null> {
  const records = await lookupHost(hostname, backend);
  return records[0]?.address ?? null;
}

/**
 * Formats DNS telemetry as a Markdown table for dashboards or terminal output.
 */
export function formatDnsTelemetryMarkdown(): string {
  const telemetry = getDnsTelemetry();
  return (
    `### 🌐 Bun Native DNS Cache & Networking Telemetry\n\n` +
    `| Metric | Value | Reference / Notes |\n` +
    `|:---|:---:|:---|\n` +
    `| **Cache Size** | \`${telemetry.size} / ${BUN_DNS_CACHE_CAPACITY} entries\` | Max capacity: ${BUN_DNS_CACHE_CAPACITY} concurrent entries |\n` +
    `| **Request Hit Rate** | \`${telemetry.hitRatePercent}%\` | (completed + inflight hits) / totalCount (all requests) |\n` +
    `| **Cache Hit Rate** | \`${telemetry.cacheHitRatePercent}%\` | Hits / (hits + misses), excluding unclassified prefetch requests |\n` +
    `| **Unclassified Requests** | \`${telemetry.unclassifiedRequests}\` | totalCount minus classified hits + misses |\n` +
    `| **Cache Hits (Completed)** | \`${telemetry.cacheHitsCompleted}\` | Cached zero-latency lookups |\n` +
    `| **Cache Hits (Inflight)** | \`${telemetry.cacheHitsInflight}\` | Simultaneous connections joined into 1 lookup |\n` +
    `| **Cache Misses** | \`${telemetry.cacheMisses}\` | Network DNS queries dispatched |\n` +
    `| **Errors** | \`${telemetry.errors}\` | Connection / resolution failures |\n` +
    `| **Cache TTL** | \`${telemetry.defaultTtlSeconds}s\` | Configurable via \`$BUN_CONFIG_DNS_TIME_TO_LIVE_SECONDS\`; invalid values use 30s |\n`
  );
}

/**
 * Benchmarks resolution latency between resolver backends ("c-ares" vs "system" vs "libc")
 * for high-frequency trading and low-latency betting operations.
 */
export async function benchmarkResolverLatency(
  hostname: string,
  backends: readonly DnsResolverBackend[] = ["c-ares", "system"],
  sampleCount: number = 3,
): Promise<ResolverBenchmarkResult> {
  const metrics: ResolverLatencyMetric[] = [];

  for (const backend of backends) {
    const samples: number[] = [];
    let addresses: string[] = [];

    for (let i = 0; i < sampleCount; i++) {
      const t0 = performance.now();
      try {
        const records = await dns.lookup(hostname, { backend });
        const elapsed = performance.now() - t0;
        samples.push(Math.round(elapsed * 1000) / 1000);
        addresses = records.map((r) => r.address);
      } catch {
        const elapsed = performance.now() - t0;
        samples.push(Math.round(elapsed * 1000) / 1000);
      }
    }

    const sorted = [...samples].sort((a, b) => a - b);
    const minMs = sorted[0] ?? 0;
    const maxMs = sorted[sorted.length - 1] ?? 0;
    const sum = sorted.reduce((acc, v) => acc + v, 0);
    const meanMs =
      sorted.length > 0 ? Math.round((sum / sorted.length) * 1000) / 1000 : 0;
    const p50Ms = sorted[Math.floor(sorted.length * 0.5)] ?? minMs;
    const p99Ms = sorted[Math.floor(sorted.length * 0.99)] ?? maxMs;

    metrics.push({
      backend,
      samplesMs: samples,
      minMs,
      maxMs,
      meanMs,
      p50Ms,
      p99Ms,
      addresses,
    });
  }

  const sortedMetrics = [...metrics].sort((a, b) => a.meanMs - b.meanMs);
  const fastest = sortedMetrics[0] ?? { backend: "system", meanMs: 1 };
  const slowest = sortedMetrics[sortedMetrics.length - 1] ?? {
    backend: "system",
    meanMs: 1,
  };
  const speedup =
    fastest.meanMs > 0
      ? Math.round((slowest.meanMs / fastest.meanMs) * 10) / 10
      : 1.0;

  return {
    hostname,
    timestamp: new Date().toISOString(),
    metrics,
    fastestBackend: fastest.backend,
    speedupFactor: Math.max(1.0, speedup),
  };
}

/**
 * Performs reverse DNS verification and hosting/proxy classification on incoming bettor IP addresses.
 */
export async function classifyIpAddress(
  ipAddress: string,
): Promise<ReverseDnsClassification> {
  let hostnames: string[] = [];
  try {
    hostnames = await resolveReverse(ipAddress);
  } catch {
    // ignore: reverse DNS lookup fails normally for unmapped IP literals
  }

  const primaryHostname = hostnames[0] ?? null;
  const combinedHostText = hostnames.join(" ").toLowerCase();

  let isDatacenterOrCloud = false;
  let isVpnOrProxySuspicious = false;
  let organization = "Residential/Unknown ISP";

  if (
    combinedHostText.includes("amazonaws.com") ||
    combinedHostText.includes("aws")
  ) {
    isDatacenterOrCloud = true;
    organization = "Amazon Web Services (AWS)";
  } else if (
    ipAddress === "1.1.1.1" ||
    ipAddress === "1.0.0.1" ||
    combinedHostText.includes("cloudflare") ||
    combinedHostText.includes("1.1.1.1") ||
    combinedHostText.includes("one.one.one.one")
  ) {
    isDatacenterOrCloud = true;
    organization = "Cloudflare Edge";
  } else if (
    ipAddress === "8.8.8.8" ||
    ipAddress === "8.8.4.4" ||
    combinedHostText.includes("google") ||
    combinedHostText.includes("1e100.net")
  ) {
    isDatacenterOrCloud = true;
    organization = "Google Cloud Platform";
  } else if (combinedHostText.includes("digitalocean")) {
    isDatacenterOrCloud = true;
    organization = "DigitalOcean VPS";
  } else if (
    combinedHostText.includes("hetzner") ||
    combinedHostText.includes("your-server.de")
  ) {
    isDatacenterOrCloud = true;
    organization = "Hetzner Online";
  } else if (combinedHostText.includes("ovh")) {
    isDatacenterOrCloud = true;
    organization = "OVHcloud";
  }

  if (
    combinedHostText.includes("vpn") ||
    combinedHostText.includes("proxy") ||
    combinedHostText.includes("tor") ||
    combinedHostText.includes("relay") ||
    combinedHostText.includes("exit")
  ) {
    isVpnOrProxySuspicious = true;
  }

  return {
    ipAddress,
    hostnames,
    primaryHostname,
    isDatacenterOrCloud,
    isVpnOrProxySuspicious,
    organization,
  };
}

/**
 * Resolves standard DNS resource records (A, AAAA, MX, TXT, CNAME) using Bun's native methods.
 */
export async function resolveDnsRecordSet(
  hostname: string,
): Promise<DnsRecordSet> {
  let aRecords: string[] = [];
  let aaaaRecords: string[] = [];
  let mxRecords: Array<{ exchange: string; priority: number }> = [];
  let txtRecords: string[][] = [];
  let cnameRecords: string[] = [];

  try {
    aRecords = extractDnsAddresses(await resolveDns(hostname, "A"));
  } catch {
    // ignore: DNS A record absence throws ENODATA/ENOTFOUND
  }
  try {
    aaaaRecords = extractDnsAddresses(await resolveDns(hostname, "AAAA"));
  } catch {
    // ignore: DNS AAAA record absence throws ENODATA/ENOTFOUND
  }
  try {
    mxRecords = await resolveDnsMx(hostname);
  } catch {
    // ignore: DNS MX record absence throws ENODATA/ENOTFOUND
  }
  try {
    txtRecords = await resolveDnsTxt(hostname);
  } catch {
    // ignore: DNS TXT record absence throws ENODATA/ENOTFOUND
  }
  try {
    cnameRecords = await resolveDnsCname(hostname);
  } catch {
    // ignore: DNS CNAME record absence throws ENODATA/ENOTFOUND
  }

  return {
    hostname,
    aRecords,
    aaaaRecords,
    mxRecords,
    txtRecords,
    cnameRecords,
    timestamp: new Date().toISOString(),
  };
}

export interface DnsFullReport extends DnsRecordSet {
  readonly capabilities: BunDnsCapabilities;
  readonly hints: DnsLookupHints;
  readonly servers: readonly string[];
  readonly nsRecords: readonly string[];
  readonly soaRecord: DnsSoaRecord | null;
  readonly caaRecords: readonly DnsCaaRecord[];
  readonly errors: Readonly<Record<string, string>>;
}

function dnsErrorCode(err: unknown): string {
  if (err && typeof err === "object" && "code" in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) return code;
  }
  return err instanceof Error ? err.message : "DNS_ERROR";
}

/**
 * Runs a full read-only `Bun.dns` diagnostic snapshot for a hostname, capturing
 * per-record-type error codes (e.g. `ENODATA`, `ENOTFOUND`, `ERR_DNS_METHOD_UNAVAILABLE`)
 * instead of silently dropping failures.
 */
export async function resolveDnsFullReport(
  hostname: string,
  target: object = dns,
): Promise<DnsFullReport> {
  const capabilities = probeBunDnsCapabilities(target);
  const hints = getDnsLookupHints(target);
  const errors: Record<string, string> = Object.create(null);

  let servers: string[] = [];
  try {
    servers = getDnsServers(target);
  } catch (err) {
    errors.servers = dnsErrorCode(err);
  }

  const run = async <T>(
    key: string,
    fn: () => Promise<T>,
    fallback: T,
  ): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      errors[key] = dnsErrorCode(err);
      return fallback;
    }
  };

  const [
    aRecords,
    aaaaRecords,
    cnameRecords,
    nsRecords,
    mxRecords,
    txtRecords,
    soaRecord,
    caaRecords,
  ] = await Promise.all([
    run("A", async () => extractDnsAddresses(await resolveDns(hostname, "A", target)), []),
    run("AAAA", async () => extractDnsAddresses(await resolveDns(hostname, "AAAA", target)), []),
    run("CNAME", () => resolveDnsCname(hostname, target), []),
    run("NS", () => resolveDnsNs(hostname, target), []),
    run("MX", () => resolveDnsMx(hostname, target), []),
    run("TXT", () => resolveDnsTxt(hostname, target), []),
    run<DnsSoaRecord | null>("SOA", () => resolveDnsSoa(hostname, target), null),
    run("CAA", () => resolveDnsCaa(hostname, target), []),
  ]);

  return {
    hostname,
    capabilities,
    hints,
    servers,
    aRecords,
    aaaaRecords,
    cnameRecords,
    nsRecords,
    mxRecords,
    txtRecords,
    soaRecord,
    caaRecords,
    errors,
    timestamp: new Date().toISOString(),
  };
}

/** Formats a `DnsFullReport` as Markdown with honest error codes for absent records. */
export function formatDnsDiagnosticsMarkdown(report: DnsFullReport): string {
  const fmt = (key: string, values: string): string => {
    if (values.length > 0) return values;
    return report.errors[key] ? `\`${report.errors[key]}\`` : "—";
  };
  return [
    `### Bun.dns Diagnostics — \`${report.hostname}\``,
    `- **Runtime Surface:** ${report.capabilities.availableConstants.length}/${BUN_DNS_CONSTANTS.length} constants · ${report.capabilities.availableMethods.length}/${BUN_DNS_METHODS.length} methods${report.capabilities.missingMethods.length > 0 ? ` (missing: \`${report.capabilities.missingMethods.join("`, `")}\`)` : ""}`,
    `- **Resolvers:** ${report.servers.length > 0 ? report.servers.map((s) => `\`${s}\``).join(", ") : (report.errors.servers ?? "—")}`,
    `- **A:** ${fmt("A", report.aRecords.map((x) => `\`${x}\``).join(", "))}`,
    `- **AAAA:** ${fmt("AAAA", report.aaaaRecords.map((x) => `\`${x}\``).join(", "))}`,
    `- **CNAME:** ${fmt("CNAME", report.cnameRecords.map((x) => `\`${x}\``).join(", "))}`,
    `- **NS:** ${fmt("NS", report.nsRecords.map((x) => `\`${x}\``).join(", "))}`,
    `- **MX:** ${fmt("MX", report.mxRecords.map((m) => `\`${m.priority} ${m.exchange}\``).join(", "))}`,
    `- **SOA:** ${report.soaRecord ? `\`${report.soaRecord.nsname} serial=${report.soaRecord.serial}\`` : fmt("SOA", "")}`,
    `- **CAA:** ${fmt("CAA", report.caaRecords.map((c) => `\`${c.issue ?? c.issuewild ?? c.iodef ?? "caa"}\``).join(", "))}`,
    `- **TXT:** ${fmt("TXT", report.txtRecords.map((chunks) => `\`${chunks.join("")}\``).join(", "))}`,
    `- **Captured:** \`${report.timestamp}\``,
  ].join("\n");
}

/**
 * Continuous background DNS cache warmer for mission-critical trading and betting desk operations.
 */
export class ContinuousDnsWarmingManager {
  private timer: Timer | null = null;
  private isRunning = false;
  private lastCycleValue: NetworkWarmth | null = null;

  constructor(
    private readonly hosts: readonly HostTarget[] = SPORTSDESK_CORE_HOSTS,
    private readonly intervalMs: number = 20_000,
    private readonly options: {
      readonly preconnect?: (origin: string) => void;
    } = {},
  ) {}

  private warmOnce(): void {
    this.lastCycleValue = warmSportsDeskNetwork(this.hosts, {
      preconnect: this.options.preconnect ?? preconnectOrigin,
    });
  }

  public start(): void {
    if (this.isRunning) return;
    this.isRunning = true;
    // Initial warmup
    this.warmOnce();
    this.timer = setInterval(() => {
      this.warmOnce();
    }, this.intervalMs);
  }

  /** Counts from the most recent warm cycle; null before the first cycle. */
  public lastCycle(): NetworkWarmth | null {
    return this.lastCycleValue;
  }

  public stop(): void {
    if (!this.isRunning) return;
    this.isRunning = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public active(): boolean {
    return this.isRunning;
  }
}
