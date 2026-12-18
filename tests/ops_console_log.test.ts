import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  compactShellJobLabel,
  formatOpsLogLine,
  scrubLogInline,
} from "../lib/ops_console_log.ts";
import {
  resetShellCaptureSkipLogCache,
  runShellCaptureDefault,
} from "../services/reporting_scheduler_service.ts";
import { SportsDeskTelegramService } from "../services/sportsdesk_telegram_bot.ts";

describe("ops_console_log formatting & scrubbing", () => {
  afterEach(() => {
    resetShellCaptureSkipLogCache();
  });

  test("formats single-line ISO timestamped entries with decoded entities and redacted secrets", () => {
    const fixed = new Date("2026-11-25T09:30:00.000Z");
    const line = formatOpsLogLine(
      "WARN",
      "telegram",
      "FAIL &lt;GSID&gt; &amp; https://api.telegram.org/bot123456:SECRET_TOKEN_XYZ\nX-Amz-Signature=deadbeef1234 Bearer eyJhbGciOiJIUzI1NiJ9.payload",
      fixed,
    );
    expect(line).toStartWith("2026-11-25T09:30:00.000Z [WARN] [telegram] ");
    expect(line).not.toContain("\n");
    expect(line).toContain("<GSID> &");
    expect(line).not.toContain("&lt;");
    expect(line).not.toContain("SECRET_TOKEN_XYZ");
    expect(line).not.toContain("deadbeef1234");
    expect(line).not.toContain("eyJhbGciOiJIUzI1NiJ9");
  });

  test("redacts bare telegram bot tokens not in URL form", () => {
    const secret = "A".repeat(35);
    const cleaned = scrubLogInline(`leaked 123456789:${secret} end`);
    expect(cleaned).not.toContain(secret);
    expect(cleaned).toContain("[REDACTED]");
  });

  test("component cannot inject forged log lines", () => {
    const fixed = new Date("2026-11-25T09:30:00.000Z");
    const line = formatOpsLogLine(
      "INFO",
      "x]\n[ERROR] [fake] injected",
      "hello",
      fixed,
    );
    expect(line).not.toContain("\n");
    expect(line).not.toContain("[fake]");
    expect(line).toStartWith("2026-11-25T09:30:00.000Z [INFO] ");
    expect(line).toContain("hello");
  });

  test("compacts verbose bun shell capture commands to script label", () => {
    expect(
      compactShellJobLabel("bun", [
        "--no-orphans",
        "--no-env-file",
        "run",
        "scripts/refresh_customer_history.ts",
      ]),
    ).toBe("scripts/refresh_customer_history.ts");
    expect(scrubLogInline("\u001b[31mred\u001b[0m\nline2")).toBe("red line2");
  });

  test("Telegram offline simulation emits one clean line without === banners or raw entities", async () => {
    const logged: string[] = [];
    const spy = spyOn(console, "log").mockImplementation(
      (...args: unknown[]) => {
        logged.push(args.map(String).join(" "));
      },
    );
    try {
      const bot = new SportsDeskTelegramService({ botToken: "", chatId: "" });
      const res = await bot.sendMessage(
        "",
        "<b>Bridge rollup</b> &amp; &lt;GSID&gt;\nLine 2",
      );
      expect(res.ok).toBe(true);
      expect(logged).toHaveLength(1);
      expect(logged[0]).toContain("[INFO] [telegram] simulated");
      expect(logged[0]).toContain("Bridge rollup & <GSID>");
      expect(logged[0]).not.toContain("====");
      expect(logged[0]).not.toContain("&lt;");
    } finally {
      spy.mockRestore();
    }
  });

  test("runShellCaptureDefault deduplicates repeated skips on default console and captures noisy stdout", async () => {
    const logged: string[] = [];
    const spy = spyOn(console, "log").mockImplementation(
      (...args: unknown[]) => {
        logged.push(args.map(String).join(" "));
      },
    );
    try {
      const spec = {
        bin: "bun",
        args: ["--no-orphans", "--no-env-file", "run", "scripts/noop.ts"],
        requires: ["DEFINITELY_UNSET_LOG_TEST_ENV"],
      };
      await runShellCaptureDefault(spec);
      await runShellCaptureDefault(spec);
      expect(logged).toHaveLength(1);
      expect(logged[0]).toContain(
        "[INFO] [shell-capture] scripts/noop.ts: skipped",
      );

      const okLines: string[] = [];
      const ok = await runShellCaptureDefault(
        {
          bin: "bun",
          args: ["-e", "console.log(JSON.stringify({ noisy: true }))"],
        },
        {
          log: (l) => okLines.push(l),
          warn: (l) => okLines.push(l),
        },
      );
      expect(ok.status).toBe("ok");
      expect(okLines).toHaveLength(1);
      expect(okLines[0]).toContain("[INFO] [shell-capture]");
      expect(okLines[0]).not.toContain('{"noisy":true}');
    } finally {
      spy.mockRestore();
    }
  });
});
