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

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";

import {
  TELEGRAM_TICKER_BOT_TOKEN_ENV,
  TELEGRAM_TICKER_CHAT_ID_ENV,
  TELEGRAM_TICKER_DEFAULT_INTERVAL_MS,
  TELEGRAM_TICKER_DEFAULT_REPEAT_INTERVAL_MS,
  TELEGRAM_TICKER_INTERVAL_MS_ENV,
  TELEGRAM_TICKER_MIN_INTERVAL_MS,
  TELEGRAM_TICKER_MIN_REPEAT_INTERVAL_MS,
  TELEGRAM_TICKER_NICKNAMES_ENV,
  TELEGRAM_TICKER_REPEAT_INTERVAL_MS_ENV,
  TELEGRAM_TICKER_REPEAT_LOGINS_ENV,
  TELEGRAM_TICKER_RICH_MESSAGES_ENV,
  TELEGRAM_TICKER_WATCH_LOGINS_ENV,
  MatchupBoardIndex,
  RepeatedLogCoalescer,
  RichFallbackLog,
  SessionBackoffProbe,
  WatchedTickerTracker,
  applyTickerConfirmIntents,
  clearTickerMessageKeyboard,
  formatDurationMs,
  formatTickerRowHtml,
  formatTickerRowRichHtml,
  formatTickerRowRichMessage,
  inferTickerLeagueSource,
  mergeConfirmIntents,
  applyTickerConfirmations,
  discoverTelegramChats,
  isValidTelegramChatId,
  parseConfirmIntents,
  parseConfirmedTickerCards,
  parseOpenTickerCards,
  parseRepeatLogins,
  parseRichMessagesEnabled,
  parseTickerNicknames,
  parseWatchLogins,
  pollWatchedTickerOnce,
  resolveTickerStatePath,
  runTickerReminderBatch,
  sendTickerTelegramMessage,
  serializeConfirmIntents,
  serializeConfirmedTickerCards,
  serializeOpenTickerCards,
  tickerConfirmationKeyboard,
  tickerRichCapability,
  watchedRowKey,
  type ConfirmIntent,
  type ConfirmedTickerCard,
  type OpenTickerCard,
  type TelegramSendResult,
} from "../lib/f402_ticker_telegram.ts";
import {
  demuxChannel,
  isSentinelChannel,
} from "../lib/f402_bet_ticker_delta.ts";
import { deriveTickerFacts } from "../lib/ticker_facts.ts";
import {
  formatShadowRouteLine,
  parseRouteShadowEnabled,
  routeTickerFacts,
  tickerRulesFromEnv,
} from "../lib/ticker_rules.ts";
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
  `  unacknowledged repeats: $${TELEGRAM_TICKER_REPEAT_LOGINS_ENV} every $${TELEGRAM_TICKER_REPEAT_INTERVAL_MS_ENV} ms (default ${TELEGRAM_TICKER_DEFAULT_REPEAT_INTERVAL_MS}, min ${TELEGRAM_TICKER_MIN_REPEAT_INTERVAL_MS})`,
  `  rich cards: $${TELEGRAM_TICKER_RICH_MESSAGES_ENV}=0 disables Bot API rich messages and forces HTML`,
  `  footer nicknames: $${TELEGRAM_TICKER_NICKNAMES_ENV}="LOGIN=NICKNAME,..." (e.g. CCC88412=GREAT_DANES)`,
  "  --once               run one poll and exit",
  "  --dry-run            one poll; print the cards that would be sent, send nothing",
  "  --from-body <path>   replay a saved getBetTicker body instead of the live API (requires --dry-run; never sends)",
  "  --publish-baseline   alert the current watched rows on the first poll instead of a silent baseline",
  "  --discover-chat      list chats that messaged the bot (getUpdates) and exit; run /start on the bot first",
  "  --test-send          send one test card to the configured chat and exit",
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

async function readOpenTickerCards(
  path: string,
): Promise<Map<string, OpenTickerCard>> {
  try {
    return parseOpenTickerCards(await Bun.file(path).text());
  } catch {
    return new Map();
  }
}

async function writeOpenTickerCards(
  path: string,
  cards: ReadonlyMap<string, OpenTickerCard>,
): Promise<void> {
  mkdirSync(dirname(path), { recursive: true });
  await Bun.write(path, serializeOpenTickerCards(cards));
}

async function readConfirmedCards(
  path: string,
): Promise<Map<string, ConfirmedTickerCard>> {
  try {
    return parseConfirmedTickerCards(await Bun.file(path).text());
  } catch {
    return new Map();
  }
}

async function writeConfirmedCards(
  path: string,
  cards: ReadonlyMap<string, ConfirmedTickerCard>,
): Promise<void> {
  await Bun.write(path, serializeConfirmedTickerCards(cards));
}

async function readConfirmIntents(
  path: string,
): Promise<Map<string, ConfirmIntent>> {
  try {
    return parseConfirmIntents(await Bun.file(path).text());
  } catch {
    return new Map();
  }
}

async function writeConfirmIntents(
  path: string,
  intents: ReadonlyMap<string, ConfirmIntent>,
): Promise<void> {
  await Bun.write(path, serializeConfirmIntents(intents));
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

  let watchLogins: readonly string[];
  try {
    watchLogins = parseWatchLogins(Bun.env[TELEGRAM_TICKER_WATCH_LOGINS_ENV]);
  } catch (error) {
    return usage(error instanceof Error ? error.message : String(error));
  }

  let repeatLogins: readonly string[];
  try {
    repeatLogins = parseRepeatLogins(
      Bun.env[TELEGRAM_TICKER_REPEAT_LOGINS_ENV],
    );
  } catch (error) {
    return usage(error instanceof Error ? error.message : String(error));
  }
  const watchedSet = new Set(watchLogins);
  for (const login of repeatLogins) {
    if (!watchedSet.has(login)) {
      return usage(
        `repeat login ${login} is not in ${TELEGRAM_TICKER_WATCH_LOGINS_ENV}`,
      );
    }
  }
  let tickerNicknames: ReturnType<typeof parseTickerNicknames>;
  try {
    tickerNicknames = parseTickerNicknames(
      Bun.env[TELEGRAM_TICKER_NICKNAMES_ENV],
    );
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

  const repeatIntervalMs = (() => {
    const raw = Bun.env[TELEGRAM_TICKER_REPEAT_INTERVAL_MS_ENV];
    if (raw === undefined || raw.trim() === "") {
      return TELEGRAM_TICKER_DEFAULT_REPEAT_INTERVAL_MS;
    }
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed)) {
      usage(`${TELEGRAM_TICKER_REPEAT_INTERVAL_MS_ENV} must be an integer`);
    }
    return Math.max(TELEGRAM_TICKER_MIN_REPEAT_INTERVAL_MS, parsed);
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

  // Phase-1 shadow mode: derive facts + route for every alerted row and log the
  // decision. Destinations are unchanged (DM); logging is fully isolated so a
  // shadow failure can never abort or delay a send.
  const routeShadow = parseRouteShadowEnabled(Bun.env);
  const tickerRules = tickerRulesFromEnv(Bun.env);
  const shadowSentinelKeys = new Set<string>();

  const sessionProbe =
    fromBody === undefined ? new SessionProbe(agentId, portalOrigin) : null;
  const baseProbe =
    fromBody !== undefined
      ? fixtureProbe(fromBody)
      : (wagerNumber: string) => sessionProbe!.probe(wagerNumber);
  const probe = async (wagerNumber: string) => {
    const result = await baseProbe(wagerNumber);
    if (routeShadow) {
      try {
        for (const tick of result.ticks) {
          if (
            isSentinelChannel(demuxChannel(tick.ticketWriter)) &&
            watchedSet.has(tick.login.trim().toUpperCase())
          ) {
            shadowSentinelKeys.add(watchedRowKey(tick));
          }
        }
        if (shadowSentinelKeys.size > 20_000) shadowSentinelKeys.clear();
      } catch {
        // Shadow diagnostics only; never disturb the poll.
      }
    }
    return result;
  };

  const tracker = new WatchedTickerTracker(watchLogins, {
    // A dry run previews the cards it would send, baseline included (as Bridge 3a does).
    publishBaseline: dryRun || values["publish-baseline"],
  });
  const boardIndex = new MatchupBoardIndex();
  const intentFailures = new Map<string, number>();

  const openCardsPath = resolveTickerStatePath("f402-ticker-open-cards.json");
  const confirmedCardsPath = resolveTickerStatePath(
    "f402-ticker-confirmed-cards.json",
  );
  const confirmIntentsPath = resolveTickerStatePath(
    "f402-ticker-confirm-intents.json",
  );
  const openCards = new Map<string, OpenTickerCard>();
  const confirmedCards = new Map<string, ConfirmedTickerCard>();
  if (!dryRun) {
    const loadedAtMs = Date.now();
    let initializedLegacyReminders = false;
    for (const [wagerNumber, card] of await readOpenTickerCards(
      openCardsPath,
    )) {
      // Legacy cards predate repeat/response tracking: start their next
      // repeat one interval from load instead of blasting every old card on
      // restart, and approximate the original alert time from the recorded
      // repeat count when only lastNotifiedAtMs exists.
      const reminderCount = card.reminderCount ?? 0;
      const firstNotifiedAtMs =
        card.firstNotifiedAtMs ??
        (card.lastNotifiedAtMs !== undefined
          ? Math.max(
              0,
              card.lastNotifiedAtMs - reminderCount * repeatIntervalMs,
            )
          : loadedAtMs);
      const lastNotifiedAtMs = card.lastNotifiedAtMs ?? loadedAtMs;
      if (
        card.firstNotifiedAtMs === undefined ||
        card.lastNotifiedAtMs === undefined
      ) {
        openCards.set(wagerNumber, {
          ...card,
          firstNotifiedAtMs,
          lastNotifiedAtMs,
        });
        initializedLegacyReminders = true;
      } else {
        openCards.set(wagerNumber, card);
      }
    }
    for (const [wagerNumber, card] of await readConfirmedCards(
      confirmedCardsPath,
    )) {
      confirmedCards.set(wagerNumber, card);
    }
    if (initializedLegacyReminders) {
      try {
        await writeOpenTickerCards(openCardsPath, openCards);
      } catch {
        // Best effort: the in-memory timestamps still govern this process.
      }
    }
  }
  let updateOffset: number | undefined;
  const richMessagesEnabled = parseRichMessagesEnabled(
    Bun.env[TELEGRAM_TICKER_RICH_MESSAGES_ENV],
  );
  const richFallbackLog = new RichFallbackLog();
  const sendMetrics = {
    rich_send_ok: 0,
    rich_content_invalid_fallback: 0,
    rate_limit_retry: 0,
    transport_error: 0,
    league_derived_by_sport_fallback: 0,
  };
  const telegramLog = (line: string): void => {
    console.error(`[f402-ticker-telegram] ${line}`);
  };
  if (!richMessagesEnabled) {
    tickerRichCapability.latchOff("disabled_by_flag", telegramLog);
  }
  const noteLeagueSource = (row: F402TickerRow): void => {
    if (inferTickerLeagueSource(row).source === "sport") {
      sendMetrics.league_derived_by_sport_fallback += 1;
    }
  };
  const recordSendMetrics = (
    result: TelegramSendResult,
    richAttempted: boolean,
  ): void => {
    if (
      result.ok &&
      richAttempted &&
      result.richFallback !== true &&
      tickerRichCapability.available
    ) {
      sendMetrics.rich_send_ok += 1;
    }
    if (result.richFallback === true) {
      sendMetrics.rich_content_invalid_fallback += 1;
    }
    if (!result.ok && result.failureClass === "rate_limited") {
      sendMetrics.rate_limit_retry += 1;
    }
    if (!result.ok && result.failureClass === "transport") {
      sendMetrics.transport_error += 1;
    }
  };
  const noteRichFallback = (
    dedupeKey: string,
    result: TelegramSendResult,
  ): void => {
    if (result.richFallback !== true) return;
    richFallbackLog.noteOnce(dedupeKey, (line) => {
      console.error(
        `[f402-ticker-telegram] ${line} metrics=${JSON.stringify(sendMetrics)}`,
      );
    });
  };

  const send = async (row: F402TickerRow): Promise<TelegramSendResult> => {
    if (routeShadow) {
      try {
        const facts = deriveTickerFacts(row, {
          firstSeenAtIso: new Date().toISOString(),
        });
        const decision = routeTickerFacts(facts, tickerRules);
        console.error(
          `[f402-ticker-telegram] ${formatShadowRouteLine(facts, decision, shadowSentinelKeys.size)}`,
        );
      } catch {
        // Shadow logging must never abort the send; destinations stay identical.
      }
    }
    const html = formatTickerRowHtml(
      row,
      undefined,
      boardIndex,
      undefined,
      undefined,
      tickerNicknames,
    );
    if (dryRun) {
      console.log(`--- would send (wager ${row.wagerNumber}) ---\n${html}`);
      return { ok: true };
    }
    const replyMarkup = tickerConfirmationKeyboard(row.wagerNumber);
    noteLeagueSource(row);
    const richOptions = {
      boardIndex,
      nicknames: tickerNicknames,
    };
    const richMessage = richMessagesEnabled
      ? formatTickerRowRichMessage(row, richOptions)
      : undefined;
    const richHtml = richMessagesEnabled
      ? formatTickerRowRichHtml(row, richOptions)
      : undefined;
    const result = await sendTickerTelegramMessage(html, {
      botToken,
      chatId,
      ...(richMessage === undefined
        ? {}
        : {
            richMessage,
            richHtml,
            fallbackText: html,
            log: telegramLog,
          }),
      ...(replyMarkup === null ? {} : { replyMarkup }),
    });
    recordSendMetrics(result, richMessage !== undefined);
    noteRichFallback(`alert:${row.wagerNumber}:v1`, result);
    if (result.ok && result.messageId !== undefined && replyMarkup !== null) {
      const sentAtMs = Date.now();
      openCards.set(row.wagerNumber, {
        messageId: result.messageId,
        row,
        firstNotifiedAtMs: sentAtMs,
        lastNotifiedAtMs: sentAtMs,
      });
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

  if (sessionProbe !== null) {
    console.error(
      `[f402-ticker-telegram] session: ${describeF402Session(readF402Session())} ` +
        `watching=${watchLogins.length} intervalMs=${intervalMs} ` +
        `repeat=${repeatLogins.length > 0 ? `${repeatLogins.join(",")}@${repeatIntervalMs}ms` : "off"} ` +
        `rich=${richMessagesEnabled ? "on" : "off"} routeShadow=${routeShadow ? "on" : "off"}`,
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
            nicknames: tickerNicknames,
            log: telegramLog,
            ...(updateOffset === undefined ? {} : { offset: updateOffset }),
            onConfirmed: async ({
              wagerNumber,
              messageId,
              decision,
              row,
              confirmedAtMs,
              firstNotifiedAtMs,
              respondedInMs,
            }) => {
              confirmedCards.set(wagerNumber, {
                messageId,
                decision,
                confirmedAt: new Date(confirmedAtMs).toISOString(),
                source: "telegram",
                row,
                ...(firstNotifiedAtMs === undefined
                  ? {}
                  : { firstNotifiedAtMs }),
                ...(respondedInMs === null ? {} : { respondedInMs }),
              });
              const response =
                respondedInMs === null
                  ? ""
                  : ` responded=${formatDurationMs(respondedInMs)}`;
              telegramConfirmations.push(
                `[f402-ticker-telegram] confirmed=1 login=${row.login} wager=${wagerNumber} decision=${decision} source=telegram${response}`,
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
              nicknames: tickerNicknames,
              log: telegramLog,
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
                const confirmed = confirmedCards.get(wagerNumber);
                if (confirmed?.source !== "desk") continue;
                const response =
                  confirmed.respondedInMs === undefined
                    ? ""
                    : ` responded=${formatDurationMs(confirmed.respondedInMs)}`;
                console.error(
                  `[f402-ticker-telegram] confirmed=1 login=${detail.login} wager=${wagerNumber} decision=${detail.decision} source=desk${response}`,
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
        // Repeat unacknowledged cards from the configured logins every
        // repeatIntervalMs until a Rebet/Pass tap or desk intent removes the
        // card from openCards. Runs after confirmations so an ack on this same
        // poll stops its reminder immediately.
        if (repeatLogins.length > 0) {
          const reminders = await runTickerReminderBatch({
            cards: openCards,
            repeatLogins,
            intervalMs: repeatIntervalMs,
            boardIndex,
            nicknames: tickerNicknames,
            now: () => Date.now(),
            send: async (html, replyMarkup, richMessage, richHtml, context) => {
              const cardRow = openCards.get(context.wagerNumber)?.row;
              if (cardRow !== undefined) noteLeagueSource(cardRow);
              const result = await sendTickerTelegramMessage(html, {
                botToken,
                chatId,
                ...(richMessagesEnabled
                  ? {
                      richMessage,
                      richHtml,
                      fallbackText: html,
                      log: telegramLog,
                    }
                  : {}),
                ...(replyMarkup === null ? {} : { replyMarkup }),
              });
              recordSendMetrics(result, richMessagesEnabled);
              noteRichFallback(context.dedupeKey, result);
              return result;
            },
            clearKeyboard: (messageId) =>
              clearTickerMessageKeyboard({ botToken, chatId, messageId }),
            persist: () => writeOpenTickerCards(openCardsPath, openCards),
            log: (line) => {
              console.error(`[f402-ticker-telegram] ${line}`);
            },
            isStopping: () => stopping,
            sleep: (ms) => Bun.sleep(ms),
          });
          if (reminders.sent > 0) flushErrorLog();
        }
      }
      if (values.once || dryRun || stopping) break;
      await Bun.sleep(intervalMs);
    } while (!stopping);
  } finally {
    flushErrorLog();
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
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
