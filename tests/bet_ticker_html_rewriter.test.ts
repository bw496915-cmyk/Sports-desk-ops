import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { parseBetTickerHtml } from "../lib/bet_ticker_html.ts";

/**
 * Production-parser regression pins for the HTMLRewriter migration.
 *
 * This file began as a prototype proving a rewriter implementation could
 * reproduce the regex parser exactly (100-row golden equality). The swap
 * landed in lib/bet_ticker_html.ts, so the duplicate implementation is
 * gone; what remains is the part that still earns its keep:
 *   - a golden sha256 over the full parsed fixture output (any future
 *     parser change that alters output fails here, even if looser
 *     field assertions elsewhere still pass), and
 *   - the two regressions the naive rewriter had, pinned on production:
 *     `<br>` separates parlay legs; double-encoded descriptions decode.
 * If the golden hash changes intentionally, update it in the same commit
 * as the parser change and review the output diff.
 */
const GOLDEN_SHA256 =
  "baa6ff92e9dd55d5948804bbfa2da5273dab64a198676f535e25596c93e9af1c";

describe("HTMLRewriter bet-ticker parser (production)", () => {
  test("golden output: sha256 over all 100 parsed fixture rows", async () => {
    const html = await Bun.file(
      join(import.meta.dir, "fixtures/bet-ticker.html"),
    ).text();
    const rows = parseBetTickerHtml(html);
    expect(rows).toHaveLength(100);
    const digest = Bun.CryptoHasher.hash(
      "sha256",
      new TextEncoder().encode(JSON.stringify(rows)),
      "hex",
    );
    expect(digest).toBe(GOLDEN_SHA256);
  });

  test("keeps <br> as a leg boundary", async () => {
    const html = await Bun.file(
      join(import.meta.dir, "fixtures/bet-ticker.html"),
    ).text();
    const parlay = parseBetTickerHtml(html).find(
      (ticket) => ticket.wagerNumber === "767469630",
    );
    expect(parlay?.ticketStructure).toBe("Parlay");
    expect(parlay?.legs).toHaveLength(2);
  });

  test("decodes the double-encoded event name", async () => {
    const html = await Bun.file(
      join(import.meta.dir, "fixtures/bet-ticker.html"),
    ).text();
    const row = parseBetTickerHtml(html).find(
      (ticket) => ticket.wagerNumber === "767469622",
    );
    expect(row?.legs[0]?.eventName).toContain("Culiacán");
  });
});
