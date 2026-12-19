/**
 * @file lib/gslive_sse.ts
 * @description Bounded SSE event ring buffer with `Bun.randomUUIDv7()` sortable IDs,
 * `Blob` frame construction, and `Last-Event-ID` replay for the GSLive ajax MCP HTTP server.
 */

export const SSE_RING_CAPACITY = 64 as const;
export const SSE_RETRY_MS = 3_000 as const;

export interface SseRingEntry {
  readonly id: string;
  readonly event: string;
  readonly data: unknown;
}

export interface SseFrameResult {
  readonly id: string;
  readonly frame: Blob;
}

const ring: SseRingEntry[] = [];

/** Format one SSE entry (`id:`, `event:`, `data:`) with trailing blank line. */
export function formatSseEntry(entry: SseRingEntry): string {
  return `id: ${entry.id}\nevent: ${entry.event}\ndata: ${JSON.stringify(entry.data)}\n\n`;
}

/**
 * Append an event to the bounded ring buffer with a sortable `Bun.randomUUIDv7()` ID
 * and return both the ID and a `text/event-stream` `Blob` frame.
 */
export function sseEvent(event: string, data: unknown): SseFrameResult {
  const id = Bun.randomUUIDv7();
  const entry: SseRingEntry = { id, event, data };
  ring.push(entry);
  if (ring.length > SSE_RING_CAPACITY) {
    ring.shift();
  }
  return {
    id,
    frame: new Blob([formatSseEntry(entry)], { type: "text/event-stream" }),
  };
}

/** Replay events recorded strictly after `lastEventId`; returns `[]` if absent or evicted. */
export function replaySince(
  lastEventId: string | null,
): readonly SseRingEntry[] {
  if (lastEventId === null || lastEventId === "") return [];
  const idx = ring.findIndex((entry) => entry.id === lastEventId);
  return idx === -1 ? [] : ring.slice(idx + 1);
}

/** Clear the ring buffer (for test isolation). */
export function resetSseRingForTests(): void {
  ring.length = 0;
}
