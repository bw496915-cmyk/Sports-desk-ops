/* eslint-disable */
/* Generated worker configuration types for nhl-odds-watcher */
interface WorkerR2ObjectHead {
  readonly key: string;
  readonly size: number;
  readonly etag: string;
  readonly httpEtag: string;
}
interface WorkerR2ObjectBody extends WorkerR2ObjectHead {
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}
interface WorkerR2ListResult {
  readonly objects: readonly WorkerR2ObjectHead[];
  readonly truncated: boolean;
  readonly cursor?: string;
  readonly delimitedPrefixes: readonly string[];
}
interface WorkerR2BucketBinding {
  list(options?: {
    readonly prefix?: string;
    readonly delimiter?: string;
    readonly cursor?: string;
    readonly limit?: number;
  }): Promise<WorkerR2ListResult>;
  get(key: string): Promise<WorkerR2ObjectBody | null>;
  put(
    key: string,
    value: string | ArrayBuffer | ArrayBufferView | ReadableStream | Blob | null,
    options?: {
      readonly onlyIf?: {
        readonly etagMatches?: string;
        readonly etagDoesNotMatch?: string;
      };
      readonly httpMetadata?: {
        readonly contentType?: string;
        readonly cacheControl?: string;
      };
    },
  ): Promise<WorkerR2ObjectHead | null>;
}
interface Env {
  readonly FOURC_ARCHIVE: WorkerR2BucketBinding;
  readonly DESK_ARCHIVE: WorkerR2BucketBinding;
  readonly REPORTS_BUCKET: WorkerR2BucketBinding;
  readonly WINDOW_BEFORE_TIP_MIN: string;
  readonly MIN_TOTAL_LINE_DELTA: string;
  readonly MIN_PROB_DELTA_PCT: string;
  readonly WAVE_CLUSTER_MIN: string;
  readonly MAX_RUNS_PER_TICK: string;
  readonly BACKTEST_DATES: string;
  readonly WATCHER_API_TOKEN?: string;
}
interface ScheduledController {
  readonly cron: string;
  readonly scheduledTime: number;
  readonly type: string;
}
interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}
declare namespace Cloudflare {
  interface GlobalProps {
    readonly mainModule: string;
  }
}
export {};
