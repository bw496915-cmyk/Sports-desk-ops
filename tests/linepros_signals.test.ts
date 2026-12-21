import { describe, expect, test } from "bun:test";
import {
  LINEPROS_API_ERROR_CODES,
  classifyLineProsErrorCode,
  classifyLineProsUserAgent,
  extractIframeSessionId,
  parseAdminAuth401Envelope,
} from "../lib/linepros_signals.ts";

describe("classifyLineProsErrorCode", () => {
  test("classifies exact documented ranges", () => {
    for (const code of LINEPROS_API_ERROR_CODES.geoRestricted) {
      expect(classifyLineProsErrorCode(code)).toEqual({
        code,
        category: "geo_restricted",
      });
      expect(classifyLineProsErrorCode(`error=${code}: restricted`)).toEqual({
        code,
        category: "geo_restricted",
      });
    }
    for (const code of LINEPROS_API_ERROR_CODES.securityCodeFailure) {
      expect(classifyLineProsErrorCode(code)).toEqual({
        code,
        category: "security_code_failure",
      });
    }
    for (const code of LINEPROS_API_ERROR_CODES.sessionCustomerMismatch) {
      expect(classifyLineProsErrorCode(String(code))).toEqual({
        code,
        category: "session_customer_mismatch",
      });
    }
  });

  test("rejects adjacent out-of-range numbers and hex wallet substrings", () => {
    for (const code of [11_000, 11_004, 12_004, 12_008, 12_063, 12_066]) {
      expect(classifyLineProsErrorCode(code)).toBeNull();
    }
    expect(
      classifyLineProsErrorCode("0x120640a1deffe6b53e291eba74acf1dbe8274528"),
    ).toBeNull();
    expect(classifyLineProsErrorCode("120640")).toBeNull();
    expect(classifyLineProsErrorCode("")).toBeNull();
    expect(classifyLineProsErrorCode(null)).toBeNull();
  });
});

describe("classifyLineProsUserAgent", () => {
  test("detects android-go-pay WebView token case-insensitively", () => {
    expect(
      classifyLineProsUserAgent("Mozilla/5.0 android-go-pay/2.1 WebView"),
    ).toEqual({
      kind: "android_go_pay_webview",
      hasAndroidGoPayToken: true,
    });
    expect(classifyLineProsUserAgent("Mozilla/5.0 ANDROID-GO-PAY")).toEqual({
      kind: "android_go_pay_webview",
      hasAndroidGoPayToken: true,
    });
    expect(classifyLineProsUserAgent("Mozilla/5.0 Safari/605.1.15")).toEqual({
      kind: "other",
      hasAndroidGoPayToken: false,
    });
    expect(classifyLineProsUserAgent("   ")).toEqual({
      kind: "missing",
      hasAndroidGoPayToken: false,
    });
    expect(classifyLineProsUserAgent(undefined)).toEqual({
      kind: "missing",
      hasAndroidGoPayToken: false,
    });
  });
});

describe("extractIframeSessionId", () => {
  test("extracts valid session ids from URLs and pathnames", () => {
    expect(extractIframeSessionId("/iframe-session/abc_123-XYZ")).toBe(
      "abc_123-XYZ",
    );
    expect(
      extractIframeSessionId(
        "https://wrapper.example.com/app/iframe-session/sess42?userAgent=foo#bar",
      ),
    ).toBe("sess42");
  });

  test("rejects traversal, malformed URLs, and missing paths", () => {
    expect(extractIframeSessionId("/iframe-session/../secret")).toBeNull();
    expect(extractIframeSessionId("/iframe-session/abc\\def")).toBeNull();
    expect(extractIframeSessionId("/iframe-session/")).toBeNull();
    expect(extractIframeSessionId("/other-session/abc")).toBeNull();
    expect(
      extractIframeSessionId("https://[invalid/iframe-session/a"),
    ).toBeNull();
  });
});

describe("parseAdminAuth401Envelope", () => {
  test("parses valid ISO-8601 timestamp and numeric code envelopes", () => {
    expect(
      parseAdminAuth401Envelope({
        timestamp: "2026-12-14T21:38:24.124Z",
        code: 12_064,
      }),
    ).toEqual({
      timestampIso: "2026-12-14T21:38:24.124Z",
      timestampMs: Date.parse("2026-12-14T21:38:24.124Z"),
      code: 12_064,
      matchedError: { code: 12_064, category: "session_customer_mismatch" },
    });

    expect(
      parseAdminAuth401Envelope({
        timestamp: "2026-12-14T15:38:24-06:00",
        errorCode: 4010,
      }),
    ).toEqual({
      timestampIso: "2026-12-14T15:38:24-06:00",
      timestampMs: Date.parse("2026-12-14T15:38:24-06:00"),
      code: 4010,
      matchedError: null,
    });
  });

  test("fails closed on malformed timestamps, non-integer codes, or non-objects", () => {
    expect(parseAdminAuth401Envelope(null)).toBeNull();
    expect(parseAdminAuth401Envelope([])).toBeNull();
    expect(
      parseAdminAuth401Envelope({ timestamp: "not-a-date", code: 12_064 }),
    ).toBeNull();
    expect(
      parseAdminAuth401Envelope({
        timestamp: "2026-12-14 21:38:24",
        code: 12_064,
      }),
    ).toBeNull();
    expect(
      parseAdminAuth401Envelope({
        timestamp: "2026-12-14T21:38:24Z",
        code: "12064",
      }),
    ).toBeNull();
    expect(
      parseAdminAuth401Envelope({
        timestamp: "2026-12-14T21:38:24Z",
        code: 12.5,
      }),
    ).toBeNull();
  });
});
