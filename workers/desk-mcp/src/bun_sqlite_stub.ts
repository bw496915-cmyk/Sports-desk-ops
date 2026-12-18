/**
 * `lib/sportsdesk_sqlite.ts` co-locates pure integer helpers (`sqlInt`,
 * `sqlIntOrNull`) with a `bun:sqlite` import; the desk MCP tools use only the
 * helpers. Wrangler aliases `bun:sqlite` here so the bundle resolves.
 *
 * Constructing a Database throws instead of returning an empty store, so a
 * future tool that tries to open one fails loudly rather than silently lying.
 */

export class Database {
  constructor() {
    throw new Error(
      "bun:sqlite is unavailable in workerd; desk-mcp tools must not open databases",
    );
  }
}

export const constants = {
  SQLITE_FCNTL_PERSIST_WAL: 0,
} as const;
