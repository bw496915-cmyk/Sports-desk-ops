---
name: linepros-manager-tools
description: Reference guide and operator playbook for LinePros Manager Tools (plive.sportswidgets.pro/manager-tools/) and its public documentation (docs.linepros.com). Use when configuring or auditing Player Profiles and Limits (#chapter-33), Global Blocking (#page-146), Detailed Market/Event Limits (#page-147), Vigorish (#page-156), Sub-Agent Configuration (#page-157), Bulk Profile Changes (#page-161), Last Bets Dashboard (#page-311), Player/Bot/Bettor/Weekly Reports (#page-453-#page-456), PAM V2, or integrating GS Manager Tools zcached-* catalogs.
---

# LinePros Manager Tools Operator & Reference Skill

Authoritative source-reference index and operational boundaries for **LinePros Manager Tools** (`plive.sportswidgets.pro/manager-tools/`). All documentation URLs below are publicly accessible without authentication.

## 1. Official Documentation Reference Index

### Manager Tools — User's Guide

Root manual: [LinePros Manager Tools — User's Guide](https://docs.linepros.com/books/manager-tools-users-guide.html)

| Operator Function                | Exact Section Title                                                 | Direct Reference                                                                                   |
| -------------------------------- | ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Player profiles and limits       | Player, Profiles and Limits                                         | [Guide (`#chapter-33`)](https://docs.linepros.com/books/manager-tools-users-guide.html#chapter-33) |
| Global blocking                  | Global Blocking                                                     | [Guide (`#page-146`)](https://docs.linepros.com/books/manager-tools-users-guide.html#page-146)     |
| Detailed market and event limits | How to set detailed limits: Show Profile Details                    | [Guide (`#page-147`)](https://docs.linepros.com/books/manager-tools-users-guide.html#page-147)     |
| Vigorish and pricing             | Vigorish                                                            | [Guide (`#page-156`)](https://docs.linepros.com/books/manager-tools-users-guide.html#page-156)     |
| Sub-agent configuration          | How to Apply Vigs or Profile Changes to Sub-Agents                  | [Guide (`#page-157`)](https://docs.linepros.com/books/manager-tools-users-guide.html#page-157)     |
| Bulk profile changes             | How to apply massive profile changes                                | [Guide (`#page-161`)](https://docs.linepros.com/books/manager-tools-users-guide.html#page-161)     |
| Last Bets dashboard              | How to View the Profile Used for a Wager in the Last Bets Dashboard | [Guide (`#page-311`)](https://docs.linepros.com/books/manager-tools-users-guide.html#page-311)     |
| Player reports                   | Player Report                                                       | [Guide (`#page-453`)](https://docs.linepros.com/books/manager-tools-users-guide.html#page-453)     |
| Bot detection reports            | Bot Report                                                          | [Guide (`#page-454`)](https://docs.linepros.com/books/manager-tools-users-guide.html#page-454)     |
| Bettor reports                   | Bettor Report                                                       | [Guide (`#page-455`)](https://docs.linepros.com/books/manager-tools-users-guide.html#page-455)     |
| Weekly player reports            | Weekly Players Report                                               | [Guide (`#page-456`)](https://docs.linepros.com/books/manager-tools-users-guide.html#page-456)     |

### Additional Official Documentation

- [Player Account Manager — V2 Manual (2026)](https://docs.linepros.com/books/pam-manual-v2.html) (`#page-466`: account wager cool-off, read-only status, odds bounds)
- [LinePros API Error Codes](https://docs.linepros.com/books/api-error-codes.html#page-34) (`11001..11003` geo/restricted, `12005..12007` security code, `12064..12065` session/customer mismatch)
- [Web PAM Integration (ES)](https://docs.linepros.com/books/web-pam-integration-espanol.html) (`#page-37`, `#page-39`, `#page-40`: retail `userAgent` query token, iframe integration, session-ended `postMessage`)
- [Android PAM Integration (EN)](https://docs.linepros.com/books/android-pam-integration-english.html) (`#page-7`, `#page-13`: `android-go-pay` WebView UA & session binding; ES `#page-19`, `#page-22` in [android-pam-integration-espanol](https://docs.linepros.com/books/android-pam-integration-espanol.html))
- [GS Wrapper](https://docs.linepros.com/books/gs-wrapper.html) (`#page-278` device framing, `#page-279` `/iframe-session/<id>` handshake)
- [Authenticating an Admin User](https://docs.linepros.com/books/authenticating-an-admin-user.html#page-26) (401 envelope with ISO-8601 `timestamp` + numeric code)
- [Incident reporting and support](https://docs.linepros.com/books/create-an-issue.html)
- [Complete LinePros documentation library](https://docs.linepros.com/)

_(Additional Manager Tools anchors indexed: [`#page-141`](https://docs.linepros.com/books/manager-tools-users-guide.html#page-141) bot delay/blocking windows → `lib/rsk06_delay_recommender.ts`, and [`#page-452`](https://docs.linepros.com/books/manager-tools-users-guide.html#page-452) report filter dimensions → `lib/f402_weblog.ts`.)_

---

## 2. Bot Detection & Profile Enforcement Semantics

- **Bot Report (`#page-454`):** Enabling the **Bot Report** toggle in **Player Report**, **Summary Report**, or **Event Report** filters the view exclusively to accounts flagged as `'suspected'` against LinePros' predefined bot detection criteria.
- **Report Filter Dimensions:** `Agent`, `Player`, `Event ID` (specific game), and `Bot reporting`.
- **Profile Enforcement (`#chapter-33`):** Enabling **`Automatically block suspected bots`** in Profile Specials blocks accounts identified by the software as possibly operated by bots.
- **Opacity Boundary:** The public User's Guide does **not** disclose numeric detection thresholds (reaction latency, shared-bet counts, or score cutoffs). Never invent or attribute specific numeric thresholds to LinePros' internal bot flag; use `sportsdesk-ops` instruments (`src/lib/syndicate_bot_detector.ts`, `src/risk/copy_pair_detector.ts`, `f402-decision-instrument`) for quantitative evidence.

---

## 3. Extracting Any Guide Section Programmatically (Bun)

Fetch and strip HTML for any `#page-<id>` or `#chapter-<id>` anchor directly from the terminal:

```sh
bun -e '
const id = "page-454"; // or chapter-33, page-146, page-311, etc.
const html = await (await fetch("https://docs.linepros.com/books/manager-tools-users-guide.html")).text();
const start = html.indexOf(`id="${id}"`);
if (start === -1) throw new Error(`Anchor not found: ${id}`);
const nextPage = html.indexOf(`id="page-`, start + 20);
const nextChap = html.indexOf(`id="chapter-`, start + 20);
const ends = [nextPage, nextChap].filter((x) => x !== -1);
const end = ends.length ? Math.min(...ends) : start + 8000;
const text = html.slice(start, end)
  .replace(/<[^>]+>/g, " ")
  .replace(/&nbsp;/g, " ")
  .replace(/&#0?39;/g, "\x27")
  .replace(/&quot;/g, "\"")
  .replace(/\s+/g, " ")
  .trim();
console.log(text);
'
```

---

## 4. `sportsdesk-ops` Manager Tools Integration Modules

- `src/lib/zcached_codec.ts` — Decodes `localStorage` `zcached-*` blobs (both uncompressed `{`/`[` JSON and UTF-16LE `0xE1 0x1B 0x25 0x08` magic + raw Deflate) and partitions `sports`, `leagues`, `markets`, and `circles` into disjoint ID maps.
- `src/lib/gslive_rfc6902_sync.ts` — Applies bounded `socket.io-client-gs` RFC 6902 JSON Patches (`MAX_RFC6902_OPS_PER_FRAME = 4096`, `MAX_RFC6902_POINTER_DEPTH = 16`, prototype-pollution guards).
- `src/lib/gslive_manager_catalog_reconciler.ts` — Reconciles decoded `zcached-*` markets against PPM catalog rows (`1..2975`) with a `Uint32Array` presence bitset and name-drift diagnostics.
- `lib/rsk06_delay_recommender.ts` — Delay tier bitsets (`tier1Words32` 12s, `tier2Words32` 11s, `tier3Words32` 10s); use this real module (not `rsk06_syndicate_delay_clamp.ts`).
- `lib/linepros_signals.ts` — Pure parsers for `api-error-codes#page-34` (`11001..11003`, `12005..12007`, `12064..12065`), `android-go-pay` WebView UA tokens, `/iframe-session/<id>` paths, and `authenticating-an-admin-user#page-26` 401 envelopes.
- `design/linepros.sources.toml` & `packages/sportsdesk-ops/src/catalog/linepros_docs_r2_ingest.ts` — Declarative source registry and R2 CAS ingestor for `docs.linepros.com/` (discovers `/books/*.html`, verifies all configured anchors, and chunks markdown payloads into `manifests/linepros-docs/latest`).
- `packages/sportsdesk-ops/src/catalog/linepros_docs_r2_transport.ts` + `scripts/linepros_docs_ingest_cli.ts` — R2 transport/CLI (`bun run linepros:docs:ingest [--dry-run]`, `linepros:docs:status`); daily LaunchAgent `infra/launchd/com.sportsdesk.linepros-docs-publish.plist`.
