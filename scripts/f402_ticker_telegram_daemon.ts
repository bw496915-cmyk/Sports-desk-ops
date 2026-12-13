#!/usr/bin/env bun
/**
 * @file f402_ticker_telegram_daemon.ts
 * @description Always-on watcher: polls the Fantasy402 bet ticker read-only through the
 * replay transport, and instantly Telegram-messages the dedicated ticker bot for every
 * new row from a watched login. The loop is `pollWatchedTickerOnce` in
 * `lib/f402_ticker_telegram.ts`; this file is only argv, session, and sleep.
 *
 * Setup (one time, see docs/runbooks/f402_ticker_telegram.md):
 *   1. Create the bot with @BotFather; /start a chat with it.
 *   2. Put TELEGRAM_TICKER_BOT_TOKEN in your 0600 env file (never in chat/repo).
 *   3. `bun run telegram:ticker -- --discover-chat` prints your numeric chat id.
 *   4. Fill TELEGRAM_TICKER_CHAT_ID + TELEGRAM_TICKER_WATCH_LOGINS, then
 *      `bun run telegram:ticker -- --once --dry-run` before going live.
 *
 * Usage:
 *   bun run telegram:ticker                                     # daemon (default 5s poll)
 *   bun run telegram:ticker -- --once                            # one poll, then exit
 *   bun run telegram:ticker -- --once --dry-run --from-body <ticker.json>
 *   bun run telegram:ticker -- --discover-chat                   # print chat ids, exit
 *
 * Exit codes: 0 ok (sent/baseline/noop), 1 poll/send failure, 2 usage/config.
 * The bot token and the F402 session are never printed; logs carry counts and codes only.
 */

import { readdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import {
  TELEGRAM_TICKER_BOT_TOKEN_ENV,
  TELEGRAM_TICKER_CHAT_ID_ENV,
  TELEGRAM_TICKER_DEFAULT_INTERVAL_MS,
  TELEGRAM_TICKER_INTERVAL_MS_ENV,
  TELEGRAM_TICKER_MIN_INTERVAL_MS,
  TELEGRAM_TICKER_WATCH_LOGINS_ENV,
  MatchupBoardIndex,
  RepeatedLogCoalescer,
  SessionBackoffProbe,
  WatchedTickerTracker,
  applyTickerConfirmIntents,
  mergeConfirmIntents,
  applyTickerConfirmations,
  discoverTelegramChats,
  formatTickerRowHtml,
  isValidTelegramChatId,
  parseConfirmIntents,
  parseConfirmedTickerCards,
  parseOpenTickerCards,
  parseWatchLogins,
  pollWatchedTickerOnce,
  sendTickerTelegramMessage,
  serializeConfirmIntents,
  serializeConfirmedTickerCards,
  serializeOpenTickerCards,
  tickerConfirmationKeyboard,
  type ConfirmIntent,
  type ConfirmedTickerCard,
  type OpenTickerCard,
  type TelegramSendResult,
} from "../lib/f402_ticker_telegram.ts";
import {
  TICKER_HEARTBEAT_FILE,
  TICKER_STATE_FILES,
  adoptLegacyStateFile,
  compactConfirmedCards,
  readTickerStateFile,
  resolveTickerStateDir,
  resolveTickerStatePath,
  summarizeTickerState,
  writeTickerStateFile,
} from "../lib/f402_ticker_state.ts";
import { buildTickerStatus, heartbeatView } from "../lib/f402_ticker_health.ts";
import {
  TICKER_LOCK_FILE,
  acquireTickerLock,
  isProcessAlive,
  readTickerLock,
} from "../lib/f402_ticker_lock.ts";
import { checkVerboseFetchSecretSafety } from "./dx_run_control.ts";
import {
  parseF402TickerRow,
  probeF402BetTicker,
  type F402Probe,
  type F402TickerRow,
} from "../lib/f402_ingest.ts";
import {
  describeF402Session,
  readF402Session,
  refreshF402Session,
  writeF402Session,
} from "../lib/f402_session.ts";
import {
  createF402ReplayTransport,
  type F402ReplayTransport,
} from "../lib/f402_replay_transport.ts";

const HELP = [
  "Usage: bun run telegram:ticker [flags]",
  "",
  `  (no --logins/--agent flags: watched logins and the agent come from the env only —
   $${TELEGRAM_TICKER_WATCH_LOGINS_ENV} and F402_AGENT_ID — because argv is visible in ps)`,
  `  --interval-ms <n>    poll every n ms, min ${TELEGRAM_TICKER_MIN_INTERVAL_MS} (default $${TELEGRAM_TICKER_INTERVAL_MS_ENV} or ${TELEGRAM_TICKER_DEFAULT_INTERVAL_MS})`,
  "  --once               run one poll and exit",
  "  --dry-run            one poll; print the cards that would be sent, send nothing",
  "  --from-body <path>   replay a saved getBetTicker body instead of the live API (requires --dry-run; never sends)",
  "  --publish-baseline   alert the current watched rows on the first poll instead of a silent baseline",
  "  --discover-chat      list chats that messaged the bot (getUpdates) and exit; run /start on the bot first",
  "  --test-send          send one test card to the configured chat and exit",
  "  --status             print the local state the daemon reads (no network) and exit",
  "  --json               with --status: emit one JSON object, exit 1 when unhealthy",
  "",
  `Telegram env: ${TELEGRAM_TICKER_BOT_TOKEN_ENV}, ${TELEGRAM_TICKER_CHAT_ID_ENV} (0600 env file or dx exec --with telegram).`,
  "F402 auth: F402_BASE_URL (portal origin), a session file (bun run session:login), F402_SESSION_FILE or F402_REPLAY_PROXY_URL.",
  "",
  "Exit codes: 0 ok, 1 poll/send failure, 2 usage/config.",
].join("\n");

function usage(message: string): never {
  console.error(`f402-ticker-telegram: ${message}\n\n${HELP}`);
  process.exit(2);
}

/**
 * Normalizes `F402_BASE_URL` and refuses anything richer than scheme://host:port.
 * A path or query would be spliced into `/cloud/api/...`, polling an endpoint the
 * session was never minted for, so it fails here instead of half-working.
 */
function parseBareOrigin(raw: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    usage("F402_BASE_URL must be a valid http(s) origin");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    usage("F402_BASE_URL must be a valid http(s) origin");
  }
  if (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") {
    usage("F402_BASE_URL must be a bare origin (no path, query, or fragment)");
  }
  return parsed;
}

/** Reads one state map, quarantining a corrupt file instead of silently starting empty. */
async function readStateMap<T>(
  path: string,
  parse: (text: string) => T,
  label: string,
): Promise<T | null> {
  const { value, quarantinedPath } = await readTickerStateFile(path, parse);
  if (quarantinedPath !== null) {
    console.error(
      `[f402-ticker-telegram] ${label} state was unparseable; moved to ${quarantinedPath}`,
    );
  }
  return value;
}

async function readOpenTickerCards(
  path: string,
): Promise<Map<string, OpenTickerCard>> {
  return (
    (await readStateMap(path, parseOpenTickerCards, "open-card")) ?? new Map()
  );
}

async function writeOpenTickerCards(
  path: string,
  cards: ReadonlyMap<string, OpenTickerCard>,
): Promise<void> {
  await writeTickerStateFile(path, serializeOpenTickerCards(cards));
}

async function readConfirmedCards(
  path: string,
): Promise<Map<string, ConfirmedTickerCard>> {
  return (
    (await readStateMap(path, parseConfirmedTickerCards, "confirmed-card")) ??
    new Map()
  );
}

/** Writes the confirmed ledger, applying retention so it cannot grow without bound. */
async function writeConfirmedCards(
  path: string,
  cards: Map<string, ConfirmedTickerCard>,
): Promise<void> {
  const { kept, droppedForAge, droppedUnparseable, droppedForCount } =
    compactConfirmedCards(cards, { nowMs: Date.now() });
  const pruned = droppedForAge + droppedForCount + droppedUnparseable;
  if (pruned > 0) {
    cards.clear();
    for (const [wagerNumber, card] of kept) cards.set(wagerNumber, card);
    console.error(
      `[f402-ticker-telegram] state: pruned confirmed=${pruned} ` +
        `(age=${droppedForAge} count=${droppedForCount} unparseable=${droppedUnparseable}) ` +
        `kept=${kept.size}`,
    );
  }
  await writeTickerStateFile(path, serializeConfirmedTickerCards(cards));
}

async function readConfirmIntents(
  path: string,
): Promise<Map<string, ConfirmIntent>> {
  return (
    (await readStateMap(path, parseConfirmIntents, "confirm-intent")) ??
    new Map()
  );
}

async function writeConfirmIntents(
  path: string,
  intents: ReadonlyMap<string, ConfirmIntent>,
): Promise<void> {
  await writeTickerStateFile(path, serializeConfirmIntents(intents));
}

const { values } = (() => {
  try {
    return parseArgs({
      args: Bun.argv.slice(2),
      options: {
        "interval-ms": { type: "string" },
        "from-body": { type: "string" },
        once: { type: "boolean", default: false },
        "dry-run": { type: "boolean", default: false },
        "publish-baseline": { type: "boolean", default: false },
        "discover-chat": { type: "boolean", default: false },
        "test-send": { type: "boolean", default: false },
        status: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (error) {
    return usage(error instanceof Error ? error.message : String(error));
  }
})();

if (values.help) {
  console.log(HELP);
  process.exit(0);
}

const botToken = (Bun.env[TELEGRAM_TICKER_BOT_TOKEN_ENV] ?? "").trim();
const chatId = (Bun.env[TELEGRAM_TICKER_CHAT_ID_ENV] ?? "").trim();

/**
 * Probe source over the replay transport. The session/backoff state machine lives in
 * `SessionBackoffProbe` (lib, unit-tested); this adapter owns only the transport —
 * created lazily through `createF402ReplayTransport()`, reset whenever the session
 * is refreshed underneath it, and closed on shutdown.
 */
class SessionProbe {
  #transport: F402ReplayTransport | null = null;
  readonly #probe: SessionBackoffProbe<
    Awaited<ReturnType<typeof refreshF402Session>>
  >;

  constructor(
    private readonly agentId: string,
    private readonly baseUrl: string,
  ) {
    this.#probe = new SessionBackoffProbe({
      readSession: () => readF402Session(),
      refreshSession: () => this.#refreshAndPersist(),
      runProbe: (session, wagerNumber) => this.#run(session, wagerNumber),
      resetTransport: () => this.#reset(),
    });
  }

  async probe(wagerNumber: string): Promise<F402Probe> {
    return this.#probe.probe(wagerNumber);
  }

  async close(): Promise<void> {
    await this.#reset();
  }

  async #reset(): Promise<void> {
    const transport = this.#transport;
    this.#transport = null;
    if (transport !== null) await transport.close();
  }

  /**
   * Forced session mint + persist, shared by both recovery layers. The daemon
   * is trusted automation (the cron `allowLiveLogin` pattern): opt into the
   * live-login gate explicitly. The bare `refreshF402Session()` call always
   * throws without `F402_LIVE_LOGIN=1`, which made unauthorized recovery
   * impossible here (2026-12-13 loop: fresh cookies, permanent 401/403).
   */
  async #refreshAndPersist(): Promise<
    Awaited<ReturnType<typeof refreshF402Session>>
  > {
    const session = await refreshF402Session({
      env: { ...Bun.env, F402_LIVE_LOGIN: "1" },
    });
    writeF402Session(session);
    return session;
  }

  async #transportOrCreate(): Promise<F402ReplayTransport> {
    if (this.#transport === null) {
      this.#transport = await createF402ReplayTransport({
        refreshSession: async () => {
          await this.#refreshAndPersist();
        },
      });
    }
    return this.#transport;
  }

  async #run(
    session: Awaited<ReturnType<typeof refreshF402Session>>,
    wagerNumber: string,
  ): Promise<F402Probe> {
    const transport = await this.#transportOrCreate();
    return probeF402BetTicker(session, {
      agentId: this.agentId,
      baseUrl: this.baseUrl,
      wagerNumber,
      maxTicks: 5_000,
      fetchImpl: (input, init) => transport.fetch(input, init),
    });
  }
}

/** Rows from a saved body: raw `{LIST}`/array, or a capture envelope `{response:{body}}`. */
function rowsFromPayload(payload: unknown): readonly unknown[] {
  if (Array.isArray(payload)) return payload;
  if (payload !== null && typeof payload === "object") {
    const record = payload as Record<string, unknown>;
    if (Array.isArray(record.LIST)) return record.LIST;
    const response = record.response;
    if (response !== null && typeof response === "object") {
      const body = (response as Record<string, unknown>).body;
      if (body !== null && typeof body === "object") {
        const list = (body as Record<string, unknown>).LIST;
        if (Array.isArray(list)) return list;
      }
    }
    const body = record.body;
    if (body !== null && typeof body === "object") {
      const list = (body as Record<string, unknown>).LIST;
      if (Array.isArray(list)) return list;
    }
  }
  throw new Error("fixture has no LIST array (raw body or capture envelope)");
}

function fixtureProbe(
  path: string,
): (wagerNumber: string) => Promise<F402Probe> {
  let rows: readonly F402TickerRow[] | null = null;
  return async (wagerNumber) => {
    if (rows === null) {
      const payload: unknown = await Bun.file(path).json();
      rows = rowsFromPayload(payload)
        .map((row) => parseF402TickerRow(row))
        .filter((row): row is F402TickerRow => row !== null);
    }
    const ticks = wagerNumber === "0" ? rows : [];
    return {
      endpoint: `fixture:${path}`,
      httpStatus: 200,
      rows: wagerNumber === "0" ? rows.length : 0,
      fields: [],
      ticks,
      durationMs: 0,
      fetchedAtIso: new Date().toISOString(),
      error: null,
    };
  };
}

async function main(): Promise<number> {
  // Hard rule (AGENTS.md): never run a fetch holding the bot token or the F402 session
  // with BUN_CONFIG_VERBOSE_FETCH on — Bun logs request URLs/headers verbatim. The dx
  // entrypoint enforces this; the direct and launchd paths bypass it, so enforce here.
  const verboseSafety = checkVerboseFetchSecretSafety(Bun.env);
  if (verboseSafety.blocked) {
    console.error(`[f402-ticker-telegram] refused: ${verboseSafety.reason}`);
    return 2;
  }

  if (values["discover-chat"]) {
    if (botToken === "") {
      usage(
        `no bot token: set ${TELEGRAM_TICKER_BOT_TOKEN_ENV} in your 0600 env file`,
      );
    }
    const chats = await discoverTelegramChats({ botToken });
    if (chats.length === 0) {
      console.log(
        "no chats yet: /start the bot in Telegram, then re-run --discover-chat",
      );
      return 1;
    }
    // Deliberately print only id + type: anyone can message the bot, so sender
    // usernames and message text are third-party data that setup does not need
    // (run this right after your own /start and take the chat id that appears).
    for (const chat of chats) {
      console.log(`chat_id=${chat.chatId} type=${chat.chatType}`);
    }
    console.log(
      `next: set ${TELEGRAM_TICKER_CHAT_ID_ENV} to the chat_id above`,
    );
    return 0;
  }

  if (values["test-send"]) {
    if (botToken === "" || chatId === "") {
      usage(
        `test-send needs ${TELEGRAM_TICKER_BOT_TOKEN_ENV} and ${TELEGRAM_TICKER_CHAT_ID_ENV}`,
      );
    }
    if (!isValidTelegramChatId(chatId)) {
      usage(
        `invalid ${TELEGRAM_TICKER_CHAT_ID_ENV}: expected a numeric Telegram chat id (see --discover-chat)`,
      );
    }
    const result = await sendTickerTelegramMessage(
      "✅ <b>F402 ticker bot</b> — test card. Live watched bets will arrive here instantly.",
      { botToken, chatId },
    );
    if (!result.ok) {
      console.error(`[f402-ticker-telegram] test-send failed: ${result.error}`);
      return 1;
    }
    console.error("[f402-ticker-telegram] test-send ok");
    return 0;
  }

  if (values.status) {
    // Local only: the maps the daemon believes right now, so "silent desk" and
    // "empty state" are distinguishable without reading logs or the portal.
    const stateDir = resolveTickerStateDir();
    const openCards = await readOpenTickerCards(
      resolveTickerStatePath(TICKER_STATE_FILES.openCards),
    );
    const confirmedCards = await readConfirmedCards(
      resolveTickerStatePath(TICKER_STATE_FILES.confirmedCards),
    );
    const confirmIntents = await readConfirmIntents(
      resolveTickerStatePath(TICKER_STATE_FILES.confirmIntents),
    );
    const summary = summarizeTickerState({
      stateDir,
      openCards,
      confirmedCards,
      confirmIntents,
    });
    const holder = readTickerLock(resolveTickerStatePath(TICKER_LOCK_FILE));
    const beat = await readTickerStateFile(
      resolveTickerStatePath(TICKER_HEARTBEAT_FILE),
      (text): Record<string, unknown> => {
        const value: unknown = JSON.parse(text);
        if (typeof value !== "object" || value === null) {
          throw new TypeError("heartbeat is not an object");
        }
        return value as Record<string, unknown>;
      },
    );
    const quarantinedFiles = ((): number => {
      try {
        return readdirSync(stateDir).filter((name) =>
          name.includes(".corrupt-"),
        ).length;
      } catch {
        return 0;
      }
    })();
    const status = buildTickerStatus({
      stateDir,
      maps: {
        openCards: summary.openCards,
        confirmedCards: summary.confirmedCards,
        confirmIntents: summary.confirmIntents,
      },
      confirmed: {
        oldest: summary.oldestConfirmedAt,
        newest: summary.newestConfirmedAt,
      },
      lock: holder,
      lockAlive: holder === null ? null : isProcessAlive(holder.pid),
      heartbeat: heartbeatView(beat.value, Date.now()),
      quarantinedFiles,
    });

    if (values.json) {
      console.log(JSON.stringify(status, null, 2));
      return status.health.ok ? 0 : 1;
    }

    console.log(`state dir: ${status.stateDir}`);
    console.log(`open cards: ${status.maps.openCards}`);
    console.log(
      `confirmed cards: ${status.maps.confirmedCards}` +
        (status.confirmed.oldest === null
          ? ""
          : ` (${status.confirmed.oldest} .. ${status.confirmed.newest})`),
    );
    console.log(`confirm intents: ${status.maps.confirmIntents}`);
    if (!status.lock.held) {
      console.log("daemon lock: free");
    } else {
      console.log(
        `daemon lock: pid ${status.lock.pid} since ${status.lock.acquiredAt}` +
          `${status.lock.alive === true ? "" : " (stale)"}`,
      );
    }
    const heart = status.heartbeat;
    if (heart === null) {
      console.log("last poll: none recorded");
    } else {
      const rows = heart.rows === null ? "" : ` rows=${heart.rows}`;
      console.log(
        `last poll: ${Math.round(heart.ageMs / 1000)}s ago status=${heart.status}` +
          ` watermark=${String(heart.watermark)}${rows}`,
      );
    }
    console.log(
      status.health.ok
        ? "health: ok"
        : `health: degraded — ${status.health.reasons.join(", ")}`,
    );
    return status.health.ok ? 0 : 1;
  }

  let watchLogins: readonly string[];
  try {
    watchLogins = parseWatchLogins(Bun.env[TELEGRAM_TICKER_WATCH_LOGINS_ENV]);
  } catch (error) {
    return usage(error instanceof Error ? error.message : String(error));
  }

  const dryRun = values["dry-run"];
  const fromBody = values["from-body"];
  // A fixture replay must never reach Telegram: captured bodies carry real customer
  // rows, and accidental sends would both leak them and look like live alerts.
  if (fromBody !== undefined && !dryRun) {
    usage(
      "--from-body requires --dry-run; fixture replays never send to Telegram",
    );
  }
  if (!dryRun && (botToken === "" || chatId === "")) {
    usage(
      `Telegram is not configured: set ${TELEGRAM_TICKER_BOT_TOKEN_ENV} and ${TELEGRAM_TICKER_CHAT_ID_ENV} (see --discover-chat)`,
    );
  }
  if (chatId !== "" && !isValidTelegramChatId(chatId)) {
    usage(
      `invalid ${TELEGRAM_TICKER_CHAT_ID_ENV}: expected a numeric Telegram chat id (see --discover-chat)`,
    );
  }

  const intervalMs = (() => {
    if (values.once || dryRun) return 0;
    const raw =
      values["interval-ms"] ??
      Bun.env[TELEGRAM_TICKER_INTERVAL_MS_ENV] ??
      String(TELEGRAM_TICKER_DEFAULT_INTERVAL_MS);
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed)) {
      usage("--interval-ms must be an integer");
    }
    return Math.max(TELEGRAM_TICKER_MIN_INTERVAL_MS, parsed);
  })();

  const agentId = (Bun.env.F402_AGENT_ID ?? "").trim();
  if (agentId === "" && fromBody === undefined) {
    usage("no agent: set F402_AGENT_ID");
  }

  // The portal origin is explicit: defaulting it silently is how the ticker ran
  // against a host that returns HTTP 403 while the session was minted for a
  // different one (2026-12-13 unauthorized loop). Fail before any network call.
  const baseUrl = (Bun.env.F402_BASE_URL ?? "").trim();
  if (baseUrl === "" && fromBody === undefined) {
    usage("no portal: set F402_BASE_URL (e.g. https://www.fantasy402.net)");
  }
  // A bare origin is the only accepted shape; the parsed origin also drops a
  // trailing slash, so the probe never builds a double-slash URL.
  const portalOrigin = baseUrl === "" ? "" : parseBareOrigin(baseUrl).origin;

  const sessionProbe =
    fromBody === undefined ? new SessionProbe(agentId, portalOrigin) : null;
  const probe =
    fromBody !== undefined
      ? fixtureProbe(fromBody)
      : (wagerNumber: string) => sessionProbe!.probe(wagerNumber);

  const tracker = new WatchedTickerTracker(watchLogins, {
    // A dry run previews the cards it would send, baseline included (as Bridge 3a does).
    publishBaseline: dryRun || values["publish-baseline"],
  });
  const boardIndex = new MatchupBoardIndex();
  const intentFailures = new Map<string, number>();

  // Per-user state: a reinstall that points the agent at another checkout must not
  // orphan the cards waiting on an operator tap (2026-12-13).
  const openCardsPath = resolveTickerStatePath(TICKER_STATE_FILES.openCards);
  const confirmedCardsPath = resolveTickerStatePath(
    TICKER_STATE_FILES.confirmedCards,
  );
  const confirmIntentsPath = resolveTickerStatePath(
    TICKER_STATE_FILES.confirmIntents,
  );
  for (const [path, fileName] of [
    [openCardsPath, TICKER_STATE_FILES.openCards],
    [confirmedCardsPath, TICKER_STATE_FILES.confirmedCards],
    [confirmIntentsPath, TICKER_STATE_FILES.confirmIntents],
  ] as const) {
    if (
      adoptLegacyStateFile(
        path,
        join(import.meta.dir, "..", "scratch", fileName),
      )
    ) {
      console.error(
        `[f402-ticker-telegram] state: adopted legacy ${fileName} from scratch/`,
      );
    }
  }
  const openCards = new Map<string, OpenTickerCard>();
  const confirmedCards = new Map<string, ConfirmedTickerCard>();
  if (!dryRun) {
    for (const [wagerNumber, card] of await readOpenTickerCards(
      openCardsPath,
    )) {
      openCards.set(wagerNumber, card);
    }
    for (const [wagerNumber, card] of await readConfirmedCards(
      confirmedCardsPath,
    )) {
      confirmedCards.set(wagerNumber, card);
    }
  }
  let updateOffset: number | undefined;

  const send = async (row: F402TickerRow): Promise<TelegramSendResult> => {
    const html = formatTickerRowHtml(row, undefined, boardIndex);
    if (dryRun) {
      console.log(`--- would send (wager ${row.wagerNumber}) ---\n${html}`);
      return { ok: true };
    }
    const replyMarkup = tickerConfirmationKeyboard(row.wagerNumber);
    const result = await sendTickerTelegramMessage(html, {
      botToken,
      chatId,
      ...(replyMarkup === null ? {} : { replyMarkup }),
    });
    if (result.ok && result.messageId !== undefined && replyMarkup !== null) {
      openCards.set(row.wagerNumber, { messageId: result.messageId, row });
      try {
        await writeOpenTickerCards(openCardsPath, openCards);
      } catch {
        // The in-memory card still accepts a tap until this process exits.
      }
    }
    if (result.ok && result.messageId !== undefined) {
      console.error(
        `[f402-ticker-telegram] sent=1 login=${row.login} wager=${row.wagerNumber} messageId=${result.messageId}`,
      );
    }
    return result;
  };

  // One daemon per state directory: a manual `--once` beside the LaunchAgent
  // would double-alert and race the maps. The lock sits beside the state.
  const lock = acquireTickerLock({
    path: resolveTickerStatePath(TICKER_LOCK_FILE),
    argv: Bun.argv.slice(2),
  });
  if (!lock.ok) {
    console.error(
      `[f402-ticker-telegram] ` +
        `${lock.holder === null ? "could not take the daemon lock" : "another daemon holds the lock"}` +
        `${lock.holder === null ? "" : ` (pid ${lock.holder.pid} since ${lock.holder.acquiredAt})`}` +
        `: ${lock.reason}; exiting without polling`,
    );
    return 0;
  }
  if (lock.recovered !== null) {
    console.error(
      `[f402-ticker-telegram] state: cleared stale daemon lock (pid ${lock.recovered.pid})`,
    );
  }
  process.once("exit", lock.release);

  const heartbeatPath = resolveTickerStatePath(TICKER_HEARTBEAT_FILE);
  const recordHeartbeat = async (
    outcome: Awaited<ReturnType<typeof pollWatchedTickerOnce>>,
  ): Promise<void> => {
    try {
      await writeTickerStateFile(
        heartbeatPath,
        JSON.stringify({
          pid: process.pid,
          at: new Date().toISOString(),
          status: outcome.status,
          watermark: outcome.watermark,
          intervalMs,
          ...("rows" in outcome ? { rows: outcome.rows } : {}),
        }),
      );
    } catch (error) {
      // Observability, not correctness: a heartbeat failure never fails a poll.
      console.error(
        `[f402-ticker-telegram] warn: heartbeat write failed: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  if (sessionProbe !== null) {
    console.error(
      `[f402-ticker-telegram] session: ${describeF402Session(readF402Session())} ` +
        `watching=${watchLogins.length} intervalMs=${intervalMs}`,
    );
  } else {
    console.error(
      `[f402-ticker-telegram] fixture=${fromBody} watching=${watchLogins.length}`,
    );
  }

  let watermark = 0;
  let stopping = false;
  const onSignal = (): void => {
    stopping = true;
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  let exitCode = 0;
  // A dead session makes every poll fail identically; coalesce those lines so a
  // permanent outage is one line plus a periodic count, not a line per poll.
  const errorLog = new RepeatedLogCoalescer();
  const flushErrorLog = (): void => {
    for (const line of errorLog.clear()) {
      console.error(`[f402-ticker-telegram] ${line}`);
    }
  };
  try {
    do {
      let outcome: Awaited<ReturnType<typeof pollWatchedTickerOnce>>;
      try {
        outcome = await pollWatchedTickerOnce({
          probe,
          tracker,
          watermark,
          send,
          boardIndex,
        });
      } catch (error) {
        // A fault escaping the outcome union (transport creation, an
        // unexpected throw) must not kill the loop: log it coalesced,
        // keep watermark + seen-set untouched, and poll again next tick.
        const key = `error: poll threw: ${error instanceof Error ? error.message : String(error)}`;
        for (const line of errorLog.record(key)) {
          console.error(`[f402-ticker-telegram] ${line}`);
        }
        exitCode = 1;
        if (values.once || dryRun || stopping) break;
        await Bun.sleep(intervalMs);
        continue;
      }
      switch (outcome.status) {
        case "sent":
          flushErrorLog();
          exitCode = 0;
          console.error(
            `[f402-ticker-telegram] sent=${outcome.sent} watched=${outcome.watched} rows=${outcome.rows} watermark=${outcome.watermark}`,
          );
          watermark = outcome.watermark;
          break;
        case "baseline":
          flushErrorLog();
          exitCode = 0;
          console.error(
            `[f402-ticker-telegram] baseline watched=${outcome.watched} rows=${outcome.rows} watermark=${outcome.watermark}`,
          );
          watermark = outcome.watermark;
          break;
        case "noop":
          flushErrorLog();
          exitCode = 0;
          watermark = outcome.watermark;
          break;
        case "send_failed":
          flushErrorLog();
          console.error(
            `[f402-ticker-telegram] send failed ` +
              `error=${outcome.error} sent=${outcome.sent} (failed rows retry next poll)`,
          );
          // Advance the drain cursor but not the seen-set: the unsent row stays
          // uncommitted and the whole-list drain re-offers it next poll.
          watermark = outcome.watermark;
          exitCode = 1;
          if (outcome.retryAfterSec !== undefined && intervalMs > 0) {
            await Bun.sleep(outcome.retryAfterSec * 1000);
          }
          break;
        case "regressed":
        case "unsettled":
        case "error": {
          const key = `${outcome.status}: ${outcome.detail} (watermark unchanged)`;
          for (const line of errorLog.record(key)) {
            console.error(`[f402-ticker-telegram] ${line}`);
          }
          exitCode = 1;
          break;
        }
      }
      if (!dryRun && botToken !== "" && chatId !== "") {
        try {
          for (const [wagerNumber, card] of await readOpenTickerCards(
            openCardsPath,
          )) {
            if (!openCards.has(wagerNumber)) openCards.set(wagerNumber, card);
          }
          const telegramConfirmations: string[] = [];
          const applied = await applyTickerConfirmations({
            botToken,
            chatId,
            cards: openCards,
            boardIndex,
            ...(updateOffset === undefined ? {} : { offset: updateOffset }),
            onConfirmed: async ({ wagerNumber, messageId, decision, row }) => {
              confirmedCards.set(wagerNumber, {
                messageId,
                decision,
                confirmedAt: new Date().toISOString(),
                source: "telegram",
                row,
              });
              telegramConfirmations.push(
                `[f402-ticker-telegram] confirmed=1 login=${row.login} wager=${wagerNumber} decision=${decision} source=telegram`,
              );
              await writeConfirmedCards(confirmedCardsPath, confirmedCards);
            },
          });
          updateOffset = applied.offset;
          if (applied.confirmed > 0) {
            console.error(
              `[f402-ticker-telegram] confirmed=${applied.confirmed}`,
            );
            for (const line of telegramConfirmations) {
              console.error(line);
            }
            await writeOpenTickerCards(openCardsPath, openCards);
          }
        } catch (error) {
          const key = `error: confirm failed: ${error instanceof Error ? error.message : String(error)}`;
          for (const line of errorLog.record(key)) {
            console.error(`[f402-ticker-telegram] ${line}`);
          }
        }
        try {
          const intents = await readConfirmIntents(confirmIntentsPath);
          if (intents.size > 0) {
            const snapshotIntents = new Map(intents);
            const before = new Map<
              string,
              { login: string; decision: ConfirmIntent["decision"] }
            >();
            for (const [wagerNumber, intent] of intents) {
              if (confirmedCards.has(wagerNumber)) continue;
              const card = openCards.get(wagerNumber);
              if (card === undefined) continue;
              before.set(wagerNumber, {
                login: card.row.login,
                decision: intent.decision,
              });
            }
            const result = await applyTickerConfirmIntents({
              botToken,
              chatId,
              cards: openCards,
              confirmed: confirmedCards,
              intents,
              intentFailures,
              boardIndex,
            });
            // Close the write-back race: a desk intent POSTed between the
            // read above and this write would otherwise be overwritten.
            // Re-read fresh immediately before writing back and merge (see
            // mergeConfirmIntents: applied/dropped originals excluded, a
            // re-posted intent with a newer requestedAt kept). The in-memory
            // map is then reset to the merged contents so the per-card
            // logging diff below stays based on this drain.
            const freshIntents = await readConfirmIntents(confirmIntentsPath);
            const mergedIntents = mergeConfirmIntents(
              snapshotIntents,
              freshIntents,
              intents,
            );
            intents.clear();
            for (const [wagerNumber, intent] of mergedIntents) {
              intents.set(wagerNumber, intent);
            }
            await writeConfirmIntents(confirmIntentsPath, intents);
            if (result.applied > 0) {
              await writeOpenTickerCards(openCardsPath, openCards);
              await writeConfirmedCards(confirmedCardsPath, confirmedCards);
              console.error(
                `[f402-ticker-telegram] confirmed=${result.applied} source=desk`,
              );
              for (const [wagerNumber, detail] of before) {
                if (intents.has(wagerNumber)) continue;
                if (confirmedCards.get(wagerNumber)?.source !== "desk")
                  continue;
                console.error(
                  `[f402-ticker-telegram] confirmed=1 login=${detail.login} wager=${wagerNumber} decision=${detail.decision} source=desk`,
                );
              }
            }
          }
        } catch (error) {
          const key = `error: confirm intents failed: ${error instanceof Error ? error.message : String(error)}`;
          for (const line of errorLog.record(key)) {
            console.error(`[f402-ticker-telegram] ${line}`);
          }
        }
      }
      await recordHeartbeat(outcome);
      if (values.once || dryRun || stopping) break;
      await Bun.sleep(intervalMs);
    } while (!stopping);
  } finally {
    flushErrorLog();
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    lock.release();
    await sessionProbe?.close();
  }
  return exitCode;
}

try {
  process.exit(await main());
} catch (error) {
  console.error(
    `[f402-ticker-telegram] fatal: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
}
