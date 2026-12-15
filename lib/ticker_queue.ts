/**
 * @file ticker_queue.ts
 * @description Per-chat paced send queue in front of the Telegram sender.
 * Telegram group budget observed live: ~17 rapid sends OK, then HTTP 429.
 * Shape: token bucket (capacity 3, refill 1 per 3s ≈ 20/min sustained),
 * minimum 1s spacing between send starts, priority classes with aging
 * (a task waiting ≥60s is promoted so `normal` cannot starve behind a
 * BIG burst). Reminders are the lowest class and droppable by policy in
 * the caller; the queue itself never drops — it delays.
 */

export type SendPriority = "critical" | "big" | "live" | "normal" | "reminder";

const BASE_PRIORITY: Record<SendPriority, number> = {
  critical: 0,
  big: 1,
  live: 2,
  normal: 3,
  reminder: 4,
};

interface QueuedTask {
  readonly seq: number;
  readonly priority: number;
  readonly enqueuedAt: number;
  readonly run: () => Promise<unknown>;
  readonly resolve: (v: unknown) => void;
  readonly reject: (e: unknown) => void;
}

interface ChatState {
  tokens: number;
  lastRefillMs: number;
  lastStartMs: number | null;
  queue: QueuedTask[];
  running: boolean;
  seq: number;
}

export interface ChatSendQueueOptions {
  readonly capacity?: number;
  readonly refillMs?: number;
  readonly minSpacingMs?: number;
  readonly starveMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export class ChatSendQueue {
  readonly #capacity: number;
  readonly #refillMs: number;
  readonly #minSpacingMs: number;
  readonly #starveMs: number;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #chats = new Map<string, ChatState>();

  constructor(options: ChatSendQueueOptions = {}) {
    this.#capacity = options.capacity ?? 3;
    this.#refillMs = options.refillMs ?? 3000;
    this.#minSpacingMs = options.minSpacingMs ?? 1000;
    this.#starveMs = options.starveMs ?? 60_000;
    this.#now = options.now ?? (() => Date.now());
    this.#sleep = options.sleep ?? ((ms) => Bun.sleep(ms));
  }

  pendingCount(chatKey?: string): number {
    if (chatKey !== undefined)
      return this.#chats.get(chatKey)?.queue.length ?? 0;
    let n = 0;
    for (const s of this.#chats.values()) n += s.queue.length;
    return n;
  }

  enqueue<T>(
    chatKey: string,
    priority: SendPriority,
    fn: () => Promise<T>,
  ): Promise<T> {
    let state = this.#chats.get(chatKey);
    if (state === undefined) {
      state = {
        tokens: this.#capacity,
        lastRefillMs: this.#now(),
        lastStartMs: null,
        queue: [],
        running: false,
        seq: 0,
      };
      this.#chats.set(chatKey, state);
    }
    return new Promise<T>((resolve, reject) => {
      state!.queue.push({
        seq: state!.seq++,
        priority: BASE_PRIORITY[priority],
        enqueuedAt: this.#now(),
        run: fn,
        resolve: resolve as (v: unknown) => void,
        reject,
      });
      void this.#drain(chatKey, state!);
    });
  }

  async #drain(chatKey: string, state: ChatState): Promise<void> {
    if (state.running) return;
    state.running = true;
    try {
      while (state.queue.length > 0) {
        const now = this.#now();
        const refilled = Math.floor(
          (now - state.lastRefillMs) / this.#refillMs,
        );
        if (refilled > 0) {
          state.tokens = Math.min(this.#capacity, state.tokens + refilled);
          state.lastRefillMs += refilled * this.#refillMs;
        }
        const spacingWait =
          state.lastStartMs === null
            ? 0
            : Math.max(0, state.lastStartMs + this.#minSpacingMs - now);
        const tokenWait =
          state.tokens >= 1 ? 0 : state.lastRefillMs + this.#refillMs - now;
        const wait = Math.max(spacingWait, tokenWait);
        if (wait > 0) {
          await this.#sleep(wait);
          continue;
        }
        // Highest effective priority first (aged tasks promoted), FIFO on ties.
        let bestIdx = 0;
        let bestEff = Infinity;
        for (let i = 0; i < state.queue.length; i++) {
          const t = state.queue[i]!;
          const eff =
            now - t.enqueuedAt >= this.#starveMs ? t.priority - 10 : t.priority;
          if (
            eff < bestEff ||
            (eff === bestEff && t.seq < state.queue[bestIdx]!.seq)
          ) {
            bestEff = eff;
            bestIdx = i;
          }
        }
        const [task] = state.queue.splice(bestIdx, 1);
        state.tokens -= 1;
        state.lastStartMs = this.#now();
        try {
          task!.resolve(await task!.run());
        } catch (e) {
          task!.reject(e);
        }
      }
    } finally {
      state.running = false;
    }
  }
}
