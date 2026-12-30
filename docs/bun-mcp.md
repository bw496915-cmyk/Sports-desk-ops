# Bun docs MCP

Official server: POST `https://bun.sh/docs/mcp` (not `/docs` — that path without `/mcp` returns 405).

Repo-native CLI (no external MCP plugin required):

```sh
bun run bun:docs-mcp probe
bun run bun:docs-mcp search "Bun.cron"
bun run bun:docs-mcp read /docs/runtime/cron
bun run bun:docs-mcp grep -- "--inspect-wait"
bun run bun:docs-mcp list /docs/runtime
```

Tools: `search_bun`, `read_bun_page`, `list_bun_pages`, `grep_bun`. `/reference/**` is not indexed.

Cursor remote MCP config (in `~/.cursor/mcp.json`):

```json
"bun-docs": { "url": "https://bun.sh/docs/mcp" }
```
