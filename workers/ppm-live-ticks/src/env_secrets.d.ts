/**
 * Augments the `wrangler types`-generated `Env` interface with Wrangler secret bindings
 * (`wrangler secret put TICKS_API_TOKEN`) without duplicating `wrangler.jsonc` bindings.
 */
declare global {
  interface Env {
    readonly TICKS_API_TOKEN?: string;
    readonly CATALOG_EVENT_FLUSH_INTERVAL_SEC?: string;
    /** Worker version metadata (wrangler `version_metadata` binding). */
    readonly CF_VERSION_METADATA?: { readonly id?: string };
    /** OpsState KV (code-version recycle stamp). Declared in wrangler.jsonc. */
    readonly OPS_STATE?: KVNamespace;
  }
}

export {};
