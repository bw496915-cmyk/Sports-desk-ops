---
name: sportsdesk-desk-tools
description: >-
  Call the sportsdesk-desk stdio MCP server for checkout status, dataset
  freshness, wager and market snapshots, the ticker, links, and endpoint
  evidence. A missing artifact is MISSING. Deploy, capture, customer-book
  dumps, and the Fantasy402 manager API are not on this server.
---

# Sportsdesk desk tools

Ask the `sportsdesk-desk` MCP server (its `tools/list` describes each tool)
instead of scraping `./bin/dx` stdout.

- `MISSING`, `artifact_missing`, `db.exists=false` and an unreachable service
  mean "no evidence". Never report them as zero wagers, records or profiles.
- Every snapshot answer carries the artifact's timestamp; quote its age with
  any count.
- The server is read-only by design: it does not deploy, capture feeds, dump
  the customer or downline book, run gates, or call the Fantasy402 manager
  API. `SPORTSDESK_ADMIN_TOKEN` belongs to the separate HTTP spine
  (`bun run mcp:serve`), not to these tools.
- Launch it as `bun <checkout>/scripts/mcp_desk_server.ts`. `bun run` with a
  relative path closes the connection when the cwd is not the checkout.
