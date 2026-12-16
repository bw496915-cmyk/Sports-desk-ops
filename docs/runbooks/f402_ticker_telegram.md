# F402 live-bet Telegram bot — operator runbook

## What this is

A dedicated Telegram bot that watches the Fantasy402 bet ticker (`Manager/getBetTicker`)
and, the moment a new bet lands from a watched account, sends you the full bet card in
Telegram: login, wager number, time, type, channel, risk / to-win / volume, and every
leg from `ShortDesc`.

It is deliberately separate from the shared desk bot (`services/sportsdesk_telegram_bot.ts`,
`TELEGRAM_BOT_TOKEN`): this watcher has its own @BotFather bot and its own env names
(`TELEGRAM_TICKER_*`), so ticker alerts never mix with reports/mini-app traffic, and
rotating one token never touches the other. It also bypasses Bridge 3a's sanitized
aggregate on purpose — that pipeline strips login and legs for the public R2/WS sinks;
this one sends the raw row to your own chat. Sentinel rows (`ALERT` mirrors, `BLOCKED`,
`NON_SPORTS_DROP`) never alert, so a ticket fires exactly once, on its real row.

## Repo-level secrets (current state, 2026-12-13)

The daemon reads `TELEGRAM_TICKER_*` from its 0600 env file; it never touches the
repo secrets. But the Actions secrets `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID` on
Sports-desk-ops currently point at **this bot** (set 2026-12-13T20:03Z), so CI failure
pages and `r2-staleness-alert` arrive in this bot's private DM. That was the
expedient unblock while the desk bot token returned 401 (#672), not the split this
runbook describes: rotating this token now breaks CI paging and R2 alerting with it.
The end state is a dedicated CI/R2 bot (or the rotated desk bot), with those two
secrets pointed back at it.

| Piece                                                                         | Path                                                                                |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Pure core (watch filter, dedupe, formatter, sender)                           | `lib/f402_ticker_telegram.ts`                                                       |
| Daemon CLI (session probe, loop, `--dry-run`/`--discover-chat`/`--test-send`) | `scripts/f402_ticker_telegram_daemon.ts` (`bun run telegram:ticker`)                |
| Management CLI (status/lifecycle/config/logs/test commands)                   | `scripts/f402_ticker_telegram_cli.ts` (`bun run telegram:ticker:ctl`)               |
| LaunchAgent installer                                                         | `scripts/install_f402_ticker_telegram_agent.sh` (`bun run telegram:ticker:install`) |
| Plist template                                                                | `infra/launchd/com.bookdeskops.sportsdesk.f402-ticker-telegram.plist`               |

## One-time setup

### 1. Create the bot (@BotFather)

In Telegram, message **@BotFather** → `/newbot` → pick a name and a username ending in
`bot`. Copy the token it returns. **Never paste the token into chat, a commit, or a
script** — it goes only into the 0600 env file below (revoke it in @BotFather if it
ever leaks). Then open your new bot and send `/start`; a bot cannot message you first.

### 2. Find your chat id

Put only the token in a scratch env file first, ask the bot for updates, and read back
the numeric chat id it reports:

```sh
mkdir -p ~/.local/state/sportsdesk && chmod 700 ~/.local/state/sportsdesk
umask 077
# editor of your choice; the file must end up 0600
$EDITOR ~/.local/state/sportsdesk/f402-ticker-telegram.env
#   TELEGRAM_TICKER_BOT_TOKEN=<token from BotFather>
chmod 600 ~/.local/state/sportsdesk/f402-ticker-telegram.env

bun --env-file ~/.local/state/sportsdesk/f402-ticker-telegram.env run \
  scripts/f402_ticker_telegram_daemon.ts --discover-chat
# -> chat_id=123456789 type=private          (only id + type are printed, by design)
```

### 3. Fill the env file and prove the path

```sh
# add to the same 0600 file:
#   TELEGRAM_TICKER_CHAT_ID=123456789
#   TELEGRAM_TICKER_WATCH_LOGINS=LOGIN1,LOGIN2
#   F402_AGENT_ID=<your agent, e.g. YOURAGENT>
#   F402_BASE_URL=https://www.fantasy402.com  # portal origin the session was minted for
#   (2026-12-15: .net stopped setting cookies scoped to itself — login there
#   mints zero scoped cookies and every refresh fails; .com mints cleanly.
#   Session origin and polling origin MUST match or every poll 403s.)
# optional: TELEGRAM_TICKER_INTERVAL_MS=5000
# optional unacknowledged repeats (default cadence 60s, floor 10s):
#   TELEGRAM_TICKER_REPEAT_LOGINS=CCC88412
#   TELEGRAM_TICKER_REPEAT_INTERVAL_MS=60000
# optional footer nickname hashtags (CCC88412 defaults to GREAT_DANES):
#   TELEGRAM_TICKER_NICKNAMES=CCC88412=GREAT_DANES

ENV=~/.local/state/sportsdesk/f402-ticker-telegram.env

# one test card to the chat (proves token + chat id, no F402 session needed)
bun --env-file "$ENV" run scripts/f402_ticker_telegram_daemon.ts --test-send

# one live poll, cards printed instead of sent (proves session + watch list)
bun --env-file "$ENV" run scripts/f402_ticker_telegram_daemon.ts --once --dry-run
```

`--dry-run` includes the baseline rows (what is already on the ticker for your logins),
so a quiet account prints just the header lines. A live run establishes a **silent
baseline** on its first poll — bets already placed before the watcher started do not
spam you; only bets placed afterwards alert. Pass `--publish-baseline` to alert the
first poll's rows too.

### 4. Run it in the foreground first

```sh
bun --env-file "$ENV" run scripts/f402_ticker_telegram_daemon.ts
# Ctrl-C to stop. Polls every 5s by default (min 2s; --interval-ms overrides).
# Watched logins and the agent come from the env file only — there are deliberately
# no --logins/--agent flags, because argv is visible to every local user in `ps`.
```

Log lines carry counts only (`sent=… watermark=…`, or the failure class) — never the
token, the session, or bet contents.

### 5. Install as a LaunchAgent (always-on on this Mac)

```sh
# from a clean checkout of the branch carrying this feature (the installer warns otherwise)
bun run telegram:ticker:install -- install
# or, if the env file does not exist yet, create it interactively (hidden token prompt):
bun run telegram:ticker:install -- install --create-env

scripts/install_f402_ticker_telegram_agent.sh status
tail -f scratch/f402-ticker-telegram.stderr.log
```

`install --print` renders the plist without writing; `--dry-run` prints the plan;
`--no-load` writes without bootstrapping; `uninstall` boots the agent out and removes
the plist (the env file is kept).

## How it polls (and the latency floor)

- Cadence: **5s default** (`TELEGRAM_TICKER_INTERVAL_MS` / `--interval-ms`, floor
  2s). Bridge 3a's reporting loop stays at its locked 15s; this watcher's whole job is
  latency, so it polls faster. Each poll drains the ticker through
  `createF402ReplayTransport()` (the cached session file / replay proxy — the only
  sanctioned live-read path) and fail-closed: a drain `error`/`regressed`/`unsettled`
  sends nothing and advances nothing.
- Dedup: a row is marked seen **only after** its Telegram send succeeds. A failed send
  retries that same row on the next poll instead of dropping it, but does not block the
  rest of the batch — one bad card never suppresses later alerts. Transport failures
  (429 `retry_after`, missing/invalid credentials) still stop the batch, and the daemon
  sleeps out a 429. Cards are clipped at HTML-entity/tag boundaries, so clipping can
  never produce a card Telegram rejects as unparseable.
- Unacknowledged repeats: `TELEGRAM_TICKER_REPEAT_LOGINS` lists logins whose open cards
  repeat every `TELEGRAM_TICKER_REPEAT_INTERVAL_MS` (default 60000ms, floor 10000ms)
  until a Rebet/Pass tap or desk intent confirms them. Each repeat is a fresh message
  with an `UNACKNOWLEDGED · REMINDER N` banner and live buttons; the superseded card
  loses its buttons so only the newest copy acknowledges the bet. The last repeat time
  and count live on the open card, so an ack stops the cadence immediately and the
  schedule survives a restart. A cycle sends at most 32 repeats so a stale backlog
  cannot burst Telegram's rate budget; content failures skip only that card while
  transport/rate-limit/credential failures stop the cycle and honor `retry_after`.
  Repeat logins must also be in `TELEGRAM_TICKER_WATCH_LOGINS`. Reminder banners
  separate the heading, login/wager, wait status, and repeat cadence into their own
  lines/blocks; each action (`Rebet`, `Pass`, `Copy`) is its own keyboard row. The
  banner shows the elapsed wait since the original alert, and a Rebet/Pass confirmation edits the
  card to `Responded in …` (the same `respondedInMs` is recorded in the confirmed
  ledger and confirmation log). Action buttons carry clear icons (`✅ Rebet`,
  `❌ Pass`, `📋 Copy #wager`). Card footers label `Placed`, `Channel`, `Agent`, and
  `VIP` separately, and a VIP that repeats the login is omitted.
- League + identity footer: the raw ticker row carries no League field (keys are
  `WagerNumber, AgentID, CustomerID, Login, WagerType, AmountWagered, InsertDateTime,
ToWinAmount, TicketWriter, VolumeAmount, ShortDesc, VIP, AgentLogin`), so the alert
  derives `League` only when proven: an explicit token in `ShortDesc` canonicalized
  (`NCAAF`/`CFB` → `CFB`, `NCAAB`/`CBB` → `CBB`, `NFL`, `NBA`, `NHL`, `MLB`, …), then
  exact team/nickname matches in the unified team registry (mixed-leg matches join with
  `·`, e.g. `NFL · NBA`). A generic sport (`Football`, `Soccer`, …) never promotes
  to a specific league: the `League:` line is omitted and the low-cardinality
  `league_derived_by_sport_fallback` metric increments. The card footer is
  `<b>ROT #<single-leg rotation></b> · <code>#LOGIN</code> · #NICKNAME` for a
  single-leg card; multi-leg cards put `ROT #…` on each leg heading and omit ROT from
  the footer. Missing rotations/nicknames drop cleanly. Nickname slugs are uppercase,
  non-alphanumeric → `_`, collapsed/trimmed, and prefixed with `_` if digit-leading;
  CCC88412 defaults to `GREAT_DANES`, and `TELEGRAM_TICKER_NICKNAMES` adds/overrides
  others as validated `LOGIN=NICKNAME` entries. Reminder banners show the login on
  its own code-styled line with `Wager #…` on its own line.
- Rich cards (Bot API 10.x): alerts and edits use `sendRichMessage` /
  `editMessageText` with `InputRichMessage.blocks` — native headings, dividers, a
  bordered 2×2 Risk/To-win table, a visible footer for `Channel`/`Agent`/`VIP`,
  collapsed `details` for the raw `Placed` timestamp (`date_time` entity, no manual
  UTF-16 offsets), and a visible `Confirmed REBET`/`Confirmed PASSED` heading with
  `Responded in …` inside an `expandable_blockquote`. Reminder cards persist
  `reminderCount` + `reminderIntervalMs`, so confirming a reminder keeps its
  `REMINDER N · ACKNOWLEDGED` banner in place and never sends a second message.
- Rich HTML fallback parity: if a locally valid `InputRichMessage.blocks` payload is
  rejected as content-invalid (HTTP 400), the same card is retried through
  `sendRichMessage` / `editMessageText` as `InputRichMessage.html` (native rich HTML:
  headings, `<hr/>`, `<table bordered compact>`, collapsed `<details>`, `<blockquote
expandable>`, `<footer>`, `<tg-time unix="…" format="wDT">`, `<code>`). Legacy
  `sendMessage` / text HTML is only used for method-level unavailability (`404` /
  method-not-found latches rich capability off process-wide once) or when the rollback
  flag `TELEGRAM_TICKER_RICH_MESSAGES=0` disables rich delivery entirely. Rich
  messages are preflighted against 32,768 UTF-8 bytes, 500 blocks, 16 nesting levels,
  blockquote nesting, and exactly one of `blocks`/`html`/`markdown`.
- Fallback/drift guard: benign edit errors (`message is not modified` is treated as
  idempotent success; `message to edit not found` / `message can't be edited`) never
  trigger fallback. 429 and transport/timeout failures back off or fail without
  fallback. Method-not-found latches capability off once with key
  `sendRichMessage_method_not_found` / `editMessageText_method_not_found`. Fallback
  logs carry a dedupe key (`alert:<wager>:v1` or `<reminder>:<wager>:<attempt>:v1`)
  and are emitted once per key with send metrics (`rich_send_ok`,
  `rich_content_invalid_fallback`, `rate_limit_retry`, `transport_error`,
  `league_derived_by_sport_fallback`).
- Session: the watcher reads the shared session cache and refreshes it once on a 401,
  with exponential backoff between refresh (login) attempts — 30s, 60s, 120s, … capped
  at 30 minutes (`sessionRefreshBackoffMs`). The backoff covers both refreshes that
  _fail_ and refreshes that succeed while the ticker still rejects the new session, so
  neither path can become a login-per-poll loop. A dead session therefore logs
  `unauthorized: session refresh backing off` and retries on schedule instead of
  hammering the portal login. For 24h coverage keep the session-refresh agent installed
  ([f402_session_refresh.md](./f402_session_refresh.md)); a dead session surfaces as a
  log line here, never as silence you can mistake for "no bets".

## Forum topics (supergroup routing)

With `TELEGRAM_TICKER_SUPERGROUP_CHAT_ID` set and RouteKeys listed in
`TELEGRAM_TICKER_GROUP_ROUTE_KEYS`, cards route into a forum supergroup
instead of the DM (per-key cutover; unset = all DM, today's behaviour).
Provision the full topic set once with
`bun run telegram:ticker:ctl topic ensure-all` (requires bot admin with
`can_manage_topics`); the daemon also creates topics lazily on first use.
The SQLite ledger (`ticker-ledger.sqlite` in the state dir) is the source
of truth for topic ids — Telegram has no list-topics API and the bot gets
no echo of its own creates. General is addressed by _omitting_
`message_thread_id` (explicit `1` is rejected on send); hide it in the
group settings after cutover if desired.

**Cutover verification & rollback.** The daemon session/boot line prints
`group=<chatId|off> routes=<keys|->` — confirm the flip there (one line)
and with `telegram:ticker:ctl topic health` (expect `configured:true`,
`isForum:true`, `canManageTopics:true`) before trusting message behavior.
Cut over one route key at a time. Rollback is config-only: remove
`TELEGRAM_TICKER_SUPERGROUP_CHAT_ID` and `TELEGRAM_TICKER_GROUP_ROUTE_KEYS`
from the env file and restart the daemon
(`launchctl kickstart -k gui/$(id -u)/com.bookdeskops.sportsdesk.f402-ticker-telegram`);
cards return to DM routing immediately. No group re-creation or ledger
migration is involved — ledger topic rows are keyed by chat id and simply
stop being used. Rehearse on a throwaway supergroup first (set id + one
route key → restart → session line + `topic health` → revert env →
restart → `group=off`) — done 2026-12-16 against the throwaway group;
production flip is the identical procedure with the production chat id:

```sh
ENVF=~/.local/state/sportsdesk/f402-ticker-telegram.env
cp -p "$ENVF" "$ENVF.bak"   # rollback copy first
# prod group: bot is admin with can_manage_topics; strip can_delete_messages
printf '\nTELEGRAM_TICKER_SUPERGROUP_CHAT_ID=<prod-id>\nTELEGRAM_TICKER_GROUP_ROUTE_KEYS=single/props\n' >> "$ENVF"
chmod 600 "$ENVF"
launchctl kickstart -k "gui/$(id -u)/com.bookdeskops.sportsdesk.f402-ticker-telegram"
grep 'session: session' scratch/f402-ticker-telegram.stderr.log | tail -1   # expect group=<prod-id>
bun run telegram:ticker:ctl topic health                                     # configured/forum/canManageTopics
bun run telegram:ticker:ctl topic ensure-all                                 # provision remaining topics
# widen TELEGRAM_TICKER_GROUP_ROUTE_KEYS one key at a time, restarting between
# rollback: cp -p "$ENVF.bak" "$ENVF" && launchctl kickstart -k gui/$(id -u)/com.bookdeskops.sportsdesk.f402-ticker-telegram
```

**Topic naming standard** (enforced in `ensureTopicFlow`, code-adjacent
definition in `lib/ticker_rules.ts`):

- **Slug** (ledger key, ≤64 chars): lowercase kebab with at most one `/`
  family separator — `single/<market>`, `parlay/<split>`, `big/<family>`,
  or standalone specials (`teaser`, `if-bet`, `unclassified`, `ops`).
- **Display name** (topic title, 1–128 chars): plain text, no `/`, no
  control characters, trimmed; `·` separates family from qualifier
  (`Parlay · SGP`); bet-type topics plural (`Teasers`, `If-bets`); no
  emoji (icon colour carries identity).

## Operating

Manage the service and its env file with `bun run telegram:ticker:ctl`:

```sh
bun run telegram:ticker:ctl status [--json]
bun run telegram:ticker:ctl start | stop | restart
bun run telegram:ticker:ctl config show [--json]
bun run telegram:ticker:ctl config set --watch-logins CC109,CCC88412 --repeat-logins CCC88412 --restart
bun run telegram:ticker:ctl config set --nicknames CCC88412=GREAT_DANES --rich-messages on --dry-run
bun run telegram:ticker:ctl config unset repeat-logins --restart
bun run telegram:ticker:ctl logs --follow --lines 100 [--stdout]
bun run telegram:ticker:ctl test-send
bun run telegram:ticker:ctl dry-run [--from-body scratch/ticker.json]
bun run telegram:ticker:ctl install [--create-env] | uninstall
```

`status` prints launchd state/pid/last exit, the redacted config summary (the bot token is
only reported as `set`/`missing` and is never printed), and open/confirmed card counts.
`config set` validates and normalizes values with the same parsers the daemon uses, changes
only the named keys (comments/unknown keys are preserved), writes the file atomically at
0600, and refuses invalid configs; `--restart` kicks the loaded agent so changes apply
immediately. `logs` reads the stderr log by default. Daemon one-shots (`test-send`,
`discover-chat`, `dry-run`) load the env file with ambient `TELEGRAM_TICKER_*` keys scrubbed
so the file is the single source of truth. Use the 0600 env file for bot-token rotation or
`install --create-env` for first-time setup.

| Situation             | Action                                                                                                                                               |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Add/remove an account | `bun run telegram:ticker:ctl config set --watch-logins <csv> --restart` (or edit `TELEGRAM_TICKER_WATCH_LOGINS` and restart)                         |
| Rotate the bot token  | New token from @BotFather → update the env file → `bun run telegram:ticker:ctl restart`                                                              |
| No alerts at all      | `bun run telegram:ticker:ctl logs --lines 100`, then `test-send` and `dry-run` (`--once --dry-run` for the daemon directly)                          |
| Too many alerts       | You are watching too much / the baseline was published; restart without `--publish-baseline`; `config unset repeat-logins --restart` to stop repeats |
| Stop it               | `bun run telegram:ticker:ctl stop` (unload) or `bun run telegram:ticker:ctl uninstall` (remove the plist; env file kept)                             |

## Verify

```sh
bun test lib/f402_ticker_telegram.test.ts tests/f402_ticker_telegram_daemon.test.ts   # filter, baseline, retry, format, repeats, sender (no network)
bun test tests/f402_ticker_telegram_cli.test.ts                                       # management CLI + env/config helpers (no network)
bun run telegram:ticker -- --help
bun run telegram:ticker:ctl --help
bash -n scripts/install_f402_ticker_telegram_agent.sh
scripts/install_f402_ticker_telegram_agent.sh install --print --repo-path "$PWD" | plutil -lint -
```

## Security notes

- The bot token lives only in the 0600 env file (or the keychain under
  `TELEGRAM_TICKER_BOT_TOKEN` via `dx exec --with telegram`, where it is registered
  in `lib/secret_manifest.ts`). The daemon refuses to start (exit 2) while
  `BUN_CONFIG_VERBOSE_FETCH` is set and any registered secret is populated — Bun logs
  request URLs/headers verbatim in that mode, and this process holds both the bot token
  (in the URL) and the F402 session cookie.
- Bet cards contain customer login + legs by design — that is the point of the bot — so
  the destination chat should be yours alone. The daemon accepts only numeric chat ids
  (users positive, groups/channels negative) and rejects `@channel` names, but a numeric
  _group_ id is still accepted — double-check the id `--discover-chat` prints is your
  private chat before installing. Startup/send-failure logs carry counts only, never
  the watched logins or wager numbers.
- `--from-body` fixture replays require `--dry-run` and refuse to run otherwise: a
  captured body must never be sent to the real chat by accident.
- Watched logins and the F402 agent are env-file only — never argv (`ps` is readable by
  every local user). `--discover-chat` prints only chat ids/types, never sender
  usernames or message text. The library sender accepts only `https://` API bases
  (`http://` solely on loopback for test doubles) because the token rides in the URL;
  the daemon itself always uses the default `https://api.telegram.org`.
- The daemon is read-only against Fantasy402: it issues only `getBetTicker` reads and
  Telegram `sendRichMessage`/`editMessageText`/`answerCallbackQuery`/`getUpdates` calls
  (falling back to `sendMessage`/`editMessageText` HTML when rich delivery is disabled
  or latched off after a method-not-found response).
