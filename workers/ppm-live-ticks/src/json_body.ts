/**
 * Bounded JSON request-body reading shared by the Worker edge router
 * (`index.ts`) and the collector Durable Object's internal fetch handler
 * (`collector_do.ts`), so the byte cap cannot drift between parse sites.
 */

/** Hard cap for JSON POST bodies, applied while streaming before any parse. */
export const MAX_JSON_BODY_BYTES = 256 * 1024;

export type BoundedJsonResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly status: 400 | 413 };

/**
 * Read a JSON request body with a byte cap enforced during streaming, so an
 * oversize payload is rejected 413 without ever buffering or parsing it
 * whole. An honest `content-length` over the cap short-circuits the read.
 */
export async function readJsonBodyBounded(
  request: Request,
  maxBytes = MAX_JSON_BODY_BYTES,
): Promise<BoundedJsonResult> {
  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    return { ok: false, status: 413 };
  }
  if (request.body === null) return { ok: false, status: 400 };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try {
        await reader.cancel();
      } catch {
        // ignore: reader may already be closed when aborting an oversize body
      }
      return { ok: false, status: 413 };
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return {
      ok: true,
      value: JSON.parse(new TextDecoder().decode(merged)) as unknown,
    };
  } catch {
    // ignore: malformed JSON maps to the caller's existing 400 shape
    return { ok: false, status: 400 };
  }
}
