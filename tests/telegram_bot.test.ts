import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  formatLiveBetAlertHtml,
  liveBetCallbackData,
  SportsDeskTelegramService,
  TelegramTestAlertInputError,
  type LiveBetAlertPayload,
  type TelegramSendMessageOptions,
  type TelegramUpdate,
} from "../services/sportsdesk_telegram_bot.ts";
import { ReportingSchedulerService } from "../services/reporting_scheduler_service.ts";

interface ApiCallBody extends TelegramSendMessageOptions {
  readonly chat_id?: string | number;
  readonly message_id?: number;
  readonly callback_query_id?: string;
  readonly text?: string;
  readonly show_alert?: boolean;
}

interface ApiCall {
  readonly method: string;
  readonly body: ApiCallBody;
}

const calls: ApiCall[] = [];
let failAnswers = false;
let failEdits = false;
let stub: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  stub = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const method = new URL(req.url).pathname.split("/").pop()!;
      calls.push({ method, body: (await req.json()) as ApiCallBody });
      if (failAnswers && method === "answerCallbackQuery") {
        return Response.json({
          ok: false,
          description: "Bad Request: query is too old",
          error_code: 400,
        });
      }
      if (failEdits && method === "editMessageReplyMarkup") {
        return Response.json({
          ok: false,
          description: "Bad Request: message can't be edited",
          error_code: 400,
        });
      }
      return Response.json({ ok: true, result: { message_id: 1 } });
    },
  });
});

afterAll(() => stub.stop(true));
beforeEach(() => {
  calls.length = 0;
  failAnswers = false;
  failEdits = false;
});

const AUTHORIZED = "100";
const env = Bun.env as Record<string, string | undefined>;

function makeBot() {
  const bot = new SportsDeskTelegramService({
    botToken: "test-token",
    chatId: AUTHORIZED,
    apiBaseUrl: `http://127.0.0.1:${stub.port}`,
    miniappUrl: "https://desk.example/miniapp",
  });
  new ReportingSchedulerService(bot);
  return bot;
}

function message(chatId: number, text: string): TelegramUpdate {
  return {
    update_id: 1,
    message: {
      message_id: 1,
      chat: { id: chatId, type: chatId < 0 ? "group" : "private" },
      text,
    },
  };
}

describe("Telegram bot commands", () => {
  test("test_assert_chatid_answers_any_chat", async () => {
    await makeBot().handleUpdate(message(999, "/chatid"));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body.chat_id).toBe("999");
    expect(calls[0]!.body.text).toContain("<code>999</code>");
  });

  test("test_assert_unauthorized_chat_gets_no_account_data", async () => {
    await makeBot().handleUpdate(message(999, "/watchlist"));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body.text).toContain("not authorized");
    expect(calls[0]!.body.text).not.toContain("RF2003");
  });

  test("test_assert_authorized_chat_gets_watchlist_and_report", async () => {
    const bot = makeBot();
    await bot.handleUpdate(message(Number(AUTHORIZED), "/watchlist"));
    await bot.handleUpdate(
      message(Number(AUTHORIZED), "/report MORNING_BRIEFING"),
    );
    expect(calls.map((c) => c.method)).toEqual(["sendMessage", "sendMessage"]);
    expect(calls[0]!.body.text).toContain("RF2003");
    expect(calls[1]!.body.text).toContain("MORNING RISK BRIEFING");
  });

  test("test_assert_bot_suffix_and_unknown_report_handled", async () => {
    await makeBot().handleUpdate(
      message(Number(AUTHORIZED), "/report@demodevdeskbot NOPE"),
    );
    expect(calls[0]!.body.text).toContain("Unknown report");
  });

  test("test_assert_check_escapes_user_input", async () => {
    await makeBot().handleUpdate(
      message(Number(AUTHORIZED), "/check <b>x</b>"),
    );
    expect(calls[0]!.body.text).not.toContain("<b>X</b>");
    expect(calls[0]!.body.text).toContain("&lt;B&gt;");
  });
});

describe("Telegram mini app buttons", () => {
  test("test_assert_private_chat_gets_web_app_and_group_gets_url", async () => {
    const bot = new SportsDeskTelegramService({
      botToken: "test-token",
      chatId: "-100200",
      apiBaseUrl: `http://127.0.0.1:${stub.port}`,
      miniappUrl: "https://desk.example/miniapp",
    });
    await bot.dispatchTestAlert("RF2003", 20000, "-100200");
    await bot.dispatchTestAlert("RF2003", 20000, "555");
    const [group, priv] = calls.map(
      (c) => c.body.reply_markup?.inline_keyboard?.[0]?.[0],
    );
    expect(group?.web_app).toBeUndefined();
    expect(group?.url).toBe(
      "https://desk.example/miniapp?tab=forensics&agent=FAKEMONEY&customer=RF2003",
    );
    expect(priv?.web_app?.url).toBe(group?.url);
  });
});

describe("Telegram callback buttons", () => {
  test("test_assert_callback_from_unauthorized_chat_is_refused", async () => {
    await makeBot().handleUpdate({
      update_id: 2,
      callback_query: {
        id: "q1",
        data: "slash:RF2003:1000",
        from: { id: 7 },
        message: { chat: { id: 999, type: "private" } },
      },
    });
    expect(calls).toEqual([
      {
        method: "answerCallbackQuery",
        body: { callback_query_id: "q1", text: "Not authorized" },
      },
    ]);
  });

  test("test_assert_callback_is_recorded_not_applied", async () => {
    await makeBot().handleUpdate({
      update_id: 3,
      callback_query: {
        id: "q2",
        data: "delay:RF2003:6",
        from: { id: 7, username: "ops" },
        message: { chat: { id: Number(AUTHORIZED), type: "private" } },
      },
    });
    expect(calls[0]!.body.text).toContain("Apply 6s delay to RF2003: recorded");
  });
});

function liveBetPayload(): LiveBetAlertPayload {
  return {
    leg: {
      sport: "Hockey",
      rotation: 63,
      periodLabel: "Game",
      selection: "Penguins",
      priceAmerican: 120,
      leg: {
        gameId: "HOCKEY:OPP_VS_PENGUINS",
        period: "game",
        subject: "PENGUINS",
        marketKind: "moneyline",
        side: "UNKNOWN",
        lineHundredths: null,
        productClass: "straight",
      },
    },
    agentId: "FAKEMONEY",
    customerId: "CC109_1",
    channel: "Internet",
    riskUSD: 10_000_000,
    toWinUSD: 12_000_000,
    ticketNumber: "772465758",
    wagerNumber: "1",
    acceptedAt: "2026-12-12 15:21:18.553",
    vip: 0,
  };
}

// Golden fixture: v2 readable layout over the external bot's message values;
// full hashes (spoiler-hidden) verified against computeComboIdentityHashes.
const LIVE_BET_GOLDEN = [
  "🏒 Hockey · #63 · Game",
  "<b>Penguins</b> — Moneyline · +120 · 2.2 (45.5% implied)",
  ``,
  `💰 Risk <b>$10,000,000</b> → win <b>$12,000,000</b>`,
  `👤 CC109_1 · FAKEMONEY · Internet · VIP 0`,
  `🎫 Ticket #772465758 · 2026-12-12 15:21:18.553`,
  ``,
  `🔑 Identity <code>HOCKEY:OPP_VS_PENGUINS|PENGUINS|moneyline|UNKNOWN|NONE|straight</code>`,
  `   hash b4f20374…56ec2512 <span class="tg-spoiler">b4f20374a9408f792591386fe54e6891f4b4b930488cdb58c881304556ec2512</span>`,
  `   shape <code>HOCKEY:OPP_VS_PENGUINS|PENGUINS|moneyline|UNKNOWN|straight</code> d7d255e5…7d9a5f59 <span class="tg-spoiler">d7d255e50fd62de958b968b0a8dcd70476a71e552f8175c96e7d2ff17d9a5f59</span>`,
  `   pick <code>HOCKEY:OPP_VS_PENGUINS|PENGUINS|moneyline|UNKNOWN</code> 45faa5ed…fb246c98 <span class="tg-spoiler">45faa5ed4005cc4a21aa47b556a072b996c8ff12bff196eea86c29bbfb246c98</span>`,
].join("\n");

describe("Live bet alert formatter", () => {
  test("test_assert_formatter_matches_golden_fixture", () => {
    expect(formatLiveBetAlertHtml(liveBetPayload())).toBe(LIVE_BET_GOLDEN);
  });

  test("test_assert_prototype_keys_fall_back_safely", () => {
    const base = liveBetPayload();
    const text = formatLiveBetAlertHtml({
      ...base,
      leg: {
        ...base.leg,
        sport: "__proto__",
        leg: { ...base.leg.leg, marketKind: "__proto__" as never },
      },
    });
    expect(text).toContain("🎲 __proto__");
    expect(text).toContain("Unknown");
    expect(text).not.toContain("[object Object]");
  });

  test("test_assert_spread_line_and_unknown_sport_fallback", () => {
    const base = liveBetPayload();
    const spread = {
      ...base,
      leg: {
        ...base.leg,
        sport: "Quidditch",
        leg: {
          ...base.leg.leg,
          marketKind: "spread" as const,
          lineHundredths: -350 as never,
        },
      },
    };
    const text = formatLiveBetAlertHtml(spread);
    expect(text).toContain("🎲 Quidditch");
    expect(text).toContain("Spread -3.50");
  });

  test("test_assert_callback_data_byte_guard", () => {
    const data = liveBetCallbackData("rebet", "772465758", "1");
    expect(new TextEncoder().encode(data).byteLength).toBeLessThanOrEqual(64);
    expect(() => liveBetCallbackData("rebet", "9".repeat(60), "1")).toThrow(
      /64 bytes/,
    );
  });

  test("test_assert_dispatch_sends_golden_text_and_keyboard", async () => {
    await makeBot().dispatchLiveBetAlert(liveBetPayload());
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("sendMessage");
    expect(calls[0]!.body.text).toBe(LIVE_BET_GOLDEN);
    expect(calls[0]!.body.reply_markup).toEqual({
      inline_keyboard: [
        [
          {
            text: "Rebet",
            style: "success",
            callback_data: "rebet:772465758:1",
          },
          {
            text: "Pass",
            style: "danger",
            callback_data: "pass:772465758:1",
          },
        ],
      ],
    });
  });
});

function liveBetCallback(
  id: string,
  data: string,
  chatId = Number(AUTHORIZED),
  messageId: number | null = 42,
): TelegramUpdate {
  return {
    update_id: 10,
    callback_query: {
      id,
      data,
      from: { id: 7, username: "ops" },
      message: {
        ...(messageId === null ? {} : { message_id: messageId }),
        chat: { id: chatId, type: "private" },
      },
    },
  };
}

describe("Live bet callback lifecycle", () => {
  test("test_assert_answer_first_then_terminal_edit", async () => {
    const bot = makeBot();
    await bot.handleUpdate(liveBetCallback("live1", "rebet:772465758:1"));
    expect(calls.map((c) => c.method)).toEqual([
      "answerCallbackQuery",
      "editMessageReplyMarkup",
    ]);
    expect(calls[0]!.body.callback_query_id).toBe("live1");
    expect(calls[0]!.body.text).toBeUndefined();
    expect(Number(calls[1]!.body.chat_id)).toBe(100);
    expect(calls[1]!.body.message_id).toBe(42);
    expect(calls[1]!.body.reply_markup).toEqual({
      inline_keyboard: [
        [
          { text: "✓ Rebet", disabled: {} },
          { text: "Pass", disabled: {} },
        ],
      ],
    });
  });

  test("test_assert_second_decision_is_alert_only_no_edit", async () => {
    const bot = makeBot();
    await bot.handleUpdate(liveBetCallback("live2", "rebet:772465758:1"));
    await bot.handleUpdate(liveBetCallback("live3", "pass:772465758:1"));
    const edits = calls.filter((c) => c.method === "editMessageReplyMarkup");
    const answers = calls.filter((c) => c.method === "answerCallbackQuery");
    expect(edits).toHaveLength(1);
    expect(answers).toHaveLength(2);
    expect(answers[1]!.body.show_alert).toBe(true);
    expect(answers[1]!.body.text).toContain("Already decided: rebet");
  });

  test("test_assert_inaccessible_message_answers_without_edit", async () => {
    const bot = makeBot();
    await bot.handleUpdate(
      liveBetCallback("live4", "pass:772465758:1", Number(AUTHORIZED), null),
    );
    expect(calls.map((c) => c.method)).toEqual(["answerCallbackQuery"]);
  });

  test("test_assert_unauthorized_rebet_is_refused_without_edit", async () => {
    const bot = makeBot();
    await bot.handleUpdate(liveBetCallback("live5", "rebet:772465758:1", 999));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("answerCallbackQuery");
    expect(calls[0]!.body.text).toBe("Not authorized");
  });
});

describe("Live bet hardening", () => {
  test("test_assert_formatter_rejects_unbounded_inputs", () => {
    const base = liveBetPayload();
    expect(() =>
      formatLiveBetAlertHtml({ ...base, riskUSD: Number.NaN }),
    ).toThrow(/riskUSD/);
    expect(() => formatLiveBetAlertHtml({ ...base, toWinUSD: -1 })).toThrow(
      /toWinUSD/,
    );
    expect(() =>
      formatLiveBetAlertHtml({
        ...base,
        leg: { ...base.leg, priceAmerican: -50 },
      }),
    ).toThrow(/priceAmerican/);
    expect(() =>
      formatLiveBetAlertHtml({
        ...base,
        leg: { ...base.leg, rotation: 63.5 },
      }),
    ).toThrow(/rotation/);
    expect(() => formatLiveBetAlertHtml({ ...base, vip: -1 })).toThrow(/vip/);
    expect(() => formatLiveBetAlertHtml({ ...base, ticketNumber: "" })).toThrow(
      /ticketNumber/,
    );
  });

  test("test_assert_decision_cap_evicts_oldest", async () => {
    const bot = new SportsDeskTelegramService({
      botToken: "test-token",
      chatId: AUTHORIZED,
      apiBaseUrl: `http://127.0.0.1:${stub.port}`,
      liveBetDecisionCap: 2,
    });
    const press = (id: string, ticket: string) =>
      bot.handleUpdate(
        liveBetCallback(id, `pass:${ticket}:1`, Number(AUTHORIZED), null),
      );
    await press("cap1", "111");
    await press("cap2", "222");
    await press("cap3", "333");
    // 333 is retained: already-decided alert, no empty answer.
    await press("cap4", "333");
    expect(calls.at(-1)!.body.text).toContain("Already decided: pass");
    // 111 was evicted: treated as a fresh decision (empty answer, no alert).
    await press("cap5", "111");
    expect(calls.at(-1)!.body.text).toBeUndefined();
  });

  test("test_assert_answer_failure_logged_and_decision_kept", async () => {
    const errSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      const bot = makeBot();
      failAnswers = true;
      await bot.handleUpdate(liveBetCallback("live6", "rebet:772465758:1"));
      failAnswers = false;
      const logged = errSpy.mock.calls.flat().join(" ");
      expect(logged).toContain("answerCallbackQuery failed");
      // Decision persisted despite the failed answer: second press is alert-only.
      await bot.handleUpdate(liveBetCallback("live7", "pass:772465758:1"));
      expect(calls.at(-1)!.body.text).toContain("Already decided: rebet");
      expect(
        calls.filter((c) => c.method === "editMessageReplyMarkup"),
      ).toHaveLength(1);
    } finally {
      errSpy.mockRestore();
    }
  });

  test("test_assert_dispatch_rejects_malformed_payload_without_sending", async () => {
    const errSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      const bot = makeBot();
      const ok = await bot.dispatchLiveBetAlert({
        ...liveBetPayload(),
        riskUSD: Number.NaN,
      });
      expect(ok).toBe(false);
      expect(calls).toHaveLength(0);
      expect(errSpy.mock.calls.flat().join(" ")).toContain(
        "live-bet alert rejected",
      );
    } finally {
      errSpy.mockRestore();
    }
  });

  test("test_assert_invalid_decision_cap_falls_back_to_default", async () => {
    for (const cap of [0, Number.NaN, 2.5]) {
      calls.length = 0;
      const bot = new SportsDeskTelegramService({
        botToken: "test-token",
        chatId: AUTHORIZED,
        apiBaseUrl: `http://127.0.0.1:${stub.port}`,
        liveBetDecisionCap: cap,
      });
      await bot.handleUpdate(
        liveBetCallback(`norm${String(cap)}a`, "pass:555:1"),
      );
      await bot.handleUpdate(
        liveBetCallback(`norm${String(cap)}b`, "pass:555:1"),
      );
      expect(calls.at(-1)!.body.text).toContain("Already decided: pass");
    }
  });

  test("test_assert_concurrent_taps_decide_once", async () => {
    const bot = makeBot();
    const first = bot.handleUpdate(
      liveBetCallback("live8", "rebet:772465758:1"),
    );
    const second = bot.handleUpdate(
      liveBetCallback("live9", "pass:772465758:1"),
    );
    await Promise.all([first, second]);
    expect(
      calls.filter((c) => c.method === "editMessageReplyMarkup"),
    ).toHaveLength(1);
    expect(
      calls.some((c) => (c.body.text ?? "").includes("Already decided: rebet")),
    ).toBe(true);
  });

  test("test_assert_formatter_rejects_oversized_message", () => {
    const base = liveBetPayload();
    expect(() =>
      formatLiveBetAlertHtml({
        ...base,
        leg: { ...base.leg, selection: "x".repeat(5000) },
      }),
    ).toThrow(/4096/);
  });

  test("test_assert_dispatch_oversized_returns_false_without_sending", async () => {
    const errSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      const base = liveBetPayload();
      const ok = await makeBot().dispatchLiveBetAlert({
        ...base,
        leg: { ...base.leg, selection: "x".repeat(5000) },
      });
      expect(ok).toBe(false);
      expect(calls).toHaveLength(0);
      expect(errSpy.mock.calls.flat().join(" ")).toContain("4096");
    } finally {
      errSpy.mockRestore();
    }
  });

  test("test_assert_invalid_callback_redelivery_answers_once", async () => {
    const bot = makeBot();
    await bot.handleUpdate(liveBetCallback("bad1", "rebet:notanumber:1"));
    await bot.handleUpdate(liveBetCallback("bad1", "rebet:notanumber:1"));
    expect(calls).toHaveLength(2);
    expect(calls[0]!.body.text).toContain("Invalid callback data");
    expect(calls[1]!.body.text).toBeUndefined();
  });

  test("test_assert_edit_failure_logged_decision_kept", async () => {
    const errSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      const bot = makeBot();
      failEdits = true;
      await bot.handleUpdate(liveBetCallback("live10", "rebet:772465758:1"));
      failEdits = false;
      expect(errSpy.mock.calls.flat().join(" ")).toContain(
        "editMessageReplyMarkup failed",
      );
      await bot.handleUpdate(liveBetCallback("live11", "pass:772465758:1"));
      expect(calls.at(-1)!.body.text).toContain("Already decided: rebet");
    } finally {
      errSpy.mockRestore();
    }
  });
});

describe("Watchlist alert escaping", () => {
  test("test_assert_watchlist_alert_escapes_html_fields", async () => {
    const bot = makeBot();
    await bot.dispatchWatchListAlert({
      customerId: "C<b>1",
      agentId: "AG<1",
      masterAgentId: "M&1",
      wagerNumber: 7,
      riskUSD: 100,
      toWinUSD: 110,
      odds: "-110",
      marketDescription: "<b>evil</b> & <script>x</script>",
      wagerType: "S<b>",
      acceptedAt: "2026-01-01 <now>",
    });
    expect(calls).toHaveLength(1);
    const text = calls[0]!.body.text ?? "";
    expect(text).toContain("&lt;b&gt;evil&lt;/b&gt;");
    expect(text).not.toContain("<b>evil</b>");
    expect(text).not.toContain("<script>");
    expect(text).toContain("&lt;now&gt;");
  });
});

describe("Telegram activity log", () => {
  test("test_assert_sends_and_commands_are_logged_newest_first", async () => {
    const path = `${tmpdir()}/sd-activity-${crypto.randomUUID()}.jsonl`;
    const bot = new SportsDeskTelegramService({
      botToken: "test-token",
      chatId: AUTHORIZED,
      apiBaseUrl: `http://127.0.0.1:${stub.port}`,
      activityLogPath: path,
    });
    await bot.handleUpdate(message(999, "/watchlist"));
    await bot.handleUpdate(message(Number(AUTHORIZED), "/check RF2003"));
    const entries = await bot.getActivity();
    expect(entries.map((e) => [e.direction, e.chatId, e.outcome])).toEqual([
      ["out", AUTHORIZED, "sent"],
      ["in", AUTHORIZED, "received"],
      ["out", "999", "sent"],
      ["in", "999", "unauthorized"],
    ]);
    expect(entries[0]!.summary).toStartWith(
      "RF2003 (Whale Volatility Concentration)",
    );
    expect(entries[0]!.summary).not.toContain("<");
    expect(await bot.getActivity(1)).toHaveLength(1);
    await rm(path, { force: true });
  });

  test("test_assert_activity_log_failure_uses_ops_format", async () => {
    const errSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      const bot = new SportsDeskTelegramService({
        botToken: "test-token",
        chatId: AUTHORIZED,
        apiBaseUrl: `http://127.0.0.1:${stub.port}`,
        activityLogPath: "/nonexistent-dir-xyz-123/activity.jsonl",
      });
      await bot.sendMessage("", "hello");
      const logged = errSpy.mock.calls.flat().map(String).join(" ");
      expect(logged).toContain("[ERROR] [telegram] activity log write failed");
    } finally {
      errSpy.mockRestore();
    }
  });

  test("test_assert_simulated_send_is_logged_with_reason", async () => {
    const path = `${tmpdir()}/sd-activity-${crypto.randomUUID()}.jsonl`;
    const bot = new SportsDeskTelegramService({
      botToken: "",
      activityLogPath: path,
    });
    await bot.sendMessage("", "<b>hello</b> &amp; bye");
    const [entry] = await bot.getActivity();
    expect(entry).toMatchObject({
      direction: "out",
      outcome: "simulated",
      summary: "hello & bye",
      detail: "TELEGRAM_BOT_TOKEN is not set",
    });
    await rm(path, { force: true });
  });
});

describe("Webview server Telegram endpoints", () => {
  let server: ReturnType<
    typeof import("../services/sportsdesk_webview_server.ts").startServer
  >;
  let base: string;
  const saved = {
    token: env.TELEGRAM_BOT_TOKEN,
    admin: env.SPORTSDESK_ADMIN_TOKEN,
    secret: env.TELEGRAM_WEBHOOK_SECRET,
  };

  beforeAll(async () => {
    delete env.TELEGRAM_BOT_TOKEN;
    env.TELEGRAM_WEBHOOK_SECRET = "hook-secret";
    const { startServer } =
      await import("../services/sportsdesk_webview_server.ts");
    server = startServer({ port: 0, hostname: "127.0.0.1" });
    base = `http://127.0.0.1:${server.port}`;
  });

  afterAll(() => {
    server.stop(true);
    for (const [key, value] of [
      ["TELEGRAM_BOT_TOKEN", saved.token],
      ["SPORTSDESK_ADMIN_TOKEN", saved.admin],
      ["TELEGRAM_WEBHOOK_SECRET", saved.secret],
    ] as const) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
  });

  test("test_assert_management_api_fails_closed_without_admin_token", async () => {
    delete env.SPORTSDESK_ADMIN_TOKEN;
    const res = await fetch(`${base}/api/telegram/status`);
    expect(res.status).toBe(503);
    expect((await fetch(`${base}/api/watchlist`)).status).toBe(503);
  });

  test("test_assert_management_api_requires_matching_bearer", async () => {
    env.SPORTSDESK_ADMIN_TOKEN = "admin-secret";
    const wrong = await fetch(`${base}/api/telegram/status`, {
      headers: { Authorization: "Bearer nope" },
    });
    expect(wrong.status).toBe(401);
    const ok = await fetch(`${base}/api/telegram/status`, {
      headers: { Authorization: "Bearer admin-secret" },
    });
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as {
      status: { mode: string; tokenConfigured: boolean };
    };
    expect(body.status.tokenConfigured).toBe(false);
    expect(body.status.mode).toBe("simulation");
  });

  test("test_assert_report_rejects_unknown_type", async () => {
    env.SPORTSDESK_ADMIN_TOKEN = "admin-secret";
    const res = await fetch(`${base}/api/telegram/report?type=NOPE`, {
      method: "POST",
      headers: { Authorization: "Bearer admin-secret" },
    });
    expect(res.status).toBe(400);
  });

  test("test_assert_alert_endpoint_requires_customer_and_stake", async () => {
    env.SPORTSDESK_ADMIN_TOKEN = "admin-secret";
    const res = await fetch(`${base}/api/telegram/alert`, {
      method: "POST",
      headers: {
        Authorization: "Bearer admin-secret",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { success: boolean; error: string };
    expect(body.success).toBe(false);
    expect(body.error).toStartWith("TelegramTestAlertInputError:");
  });

  test("test_assert_webhook_rejects_wrong_secret", async () => {
    const res = await fetch(`${base}/telegram/webhook`, {
      method: "POST",
      headers: {
        "X-Telegram-Bot-Api-Secret-Token": "wrong",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ update_id: 1 }),
    });
    expect(res.status).toBe(401);
    const ok = await fetch(`${base}/telegram/webhook`, {
      method: "POST",
      headers: {
        "X-Telegram-Bot-Api-Secret-Token": "hook-secret",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ update_id: 1 }),
    });
    expect(ok.status).toBe(200);
  });

  test("test_assert_activity_endpoint_is_admin_guarded", async () => {
    env.SPORTSDESK_ADMIN_TOKEN = "admin-secret";
    expect((await fetch(`${base}/api/telegram/activity`)).status).toBe(401);
    const res = await fetch(`${base}/api/telegram/activity?limit=5`, {
      headers: { Authorization: "Bearer admin-secret" },
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { entries: unknown[] }).entries).toBeArray();
  });

  test("test_assert_miniapp_trailing_slash_is_served", async () => {
    expect((await fetch(`${base}/miniapp/?tab=forensics`)).status).toBe(200);
  });
});

describe("Telegram FetchSession warm-up", () => {
  test("warmOnInit warms through fetchSession.fetch HEAD without global fetch.preconnect", async () => {
    const fetchCalls: Array<{
      url: string | URL | Request;
      init?: BunFetchRequestInit | undefined;
    }> = [];

    const bot = new SportsDeskTelegramService({
      botToken: "123:test-token",
      chatId: "456",
      apiBaseUrl: "http://127.0.0.1:49999/",
      activityLogPath: null,
      warmOnInit: true,
      fetchSession: {
        fetch: async (input, init) => {
          fetchCalls.push({ url: input, init });
          return new Response(null, { status: 200 });
        },
        close: () => {},
      },
    });

    // Allow the fire-and-forget microtask in constructor to settle
    await Bun.sleep(10);

    const botSource = await Bun.file(
      new URL("../services/sportsdesk_telegram_bot.ts", import.meta.url),
    ).text();
    const botCode = botSource
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    expect(botCode).not.toContain("fetch.preconnect(");
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]!.url).toBe("http://127.0.0.1:49999/");
    expect(fetchCalls[0]!.init?.method).toBe("HEAD");
    expect(fetchCalls[0]!.init?.signal).toBeInstanceOf(AbortSignal);
    expect(await bot.warmSession()).toBe(true);
  });

  test("warmSession returns false cleanly on fetch rejection and in non-live mode", async () => {
    const failingBot = new SportsDeskTelegramService({
      botToken: "123:test-token",
      chatId: "456",
      apiBaseUrl: "http://127.0.0.1:49999",
      activityLogPath: null,
      warmOnInit: false,
      fetchSession: {
        fetch: async () => {
          throw new Error("ECONNREFUSED");
        },
        close: () => {},
      },
    });
    expect(await failingBot.warmSession(50)).toBe(false);

    const dryRunBot = new SportsDeskTelegramService({
      botToken: "",
      chatId: "",
      apiBaseUrl: "http://127.0.0.1:49999",
      activityLogPath: null,
      warmOnInit: false,
    });
    expect(await dryRunBot.warmSession(50)).toBe(false);
  });
});

describe("Telegram test alerts and reports carry no invented figures", () => {
  test("test_assert_test_alert_requires_watch_list_customer_and_stake", async () => {
    const bot = makeBot();
    await expect(bot.dispatchTestAlert("", 20000)).rejects.toThrow(
      TelegramTestAlertInputError,
    );
    await expect(
      bot.dispatchTestAlert("NOT_WATCHED_42", 20000),
    ).rejects.toThrow("is not on the watch list");
    await expect(bot.dispatchTestAlert("RF2003", Number.NaN)).rejects.toThrow(
      "riskUSD must be a positive number",
    );
    await expect(bot.dispatchTestAlert("RF2003", 0)).rejects.toThrow(
      TelegramTestAlertInputError,
    );
    expect(calls).toHaveLength(0);
  });

  test("test_assert_test_alert_is_labelled_synthetic_with_the_given_stake", async () => {
    await makeBot().dispatchTestAlert("RF2003", 1100, AUTHORIZED);
    const text = calls[0]!.body.text;
    expect(text).toContain("TEST ALERT (synthetic payload, not a real wager)");
    expect(text).toContain("$1,100.00");
    expect(text).not.toContain("Kansas City Chiefs");
  });

  test("test_assert_alert_test_command_without_args_names_the_error", async () => {
    await makeBot().handleUpdate(message(Number(AUTHORIZED), "/alert_test"));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body.text).toContain("TelegramTestAlertInputError");
    expect(calls[0]!.body.text).toContain("Usage: /alert_test");
  });

  test("test_assert_reports_mark_unsourced_sections_unmeasured", () => {
    const scheduler = new ReportingSchedulerService(makeBot());
    const midday = scheduler.generateReport("MIDDAY_STEAM").contentHtml;
    const evening = scheduler.generateReport("EVENING_SETTLEMENT").contentHtml;
    expect(midday).toContain("unmeasured (no per-customer intraday source");
    expect(midday).not.toContain("+$33,858");
    expect(evening).toContain("unmeasured (no per-sub-agent settlement source");
    expect(evening).not.toContain("RF2003 whale swing");
  });
});
