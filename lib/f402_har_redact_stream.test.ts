import { describe, expect, test } from "bun:test";

import {
  prepareRedactedHarText,
  redactHarJsonText,
} from "./f402_har_redact_stream.ts";
import { sweepRedactedCaptureText } from "./f402_har_redaction_sweep.ts";
import { PRODUCTION_PASSWORD_SENTINEL } from "./f402_production_fixture_redaction.ts";

function har(contentText: string, mimeType = "application/json") {
  return {
    log: {
      version: "1.2",
      entries: [
        {
          startedDateTime: "2026-12-05T00:00:00.000Z",
          request: {
            method: "POST",
            url: "https://fantasy402.example/cloud/api/Manager/getSomething",
            headers: [{ name: "x-requested-with", value: "XMLHttpRequest" }],
          },
          response: {
            status: 200,
            headers: [{ name: "content-type", value: mimeType }],
            content: { mimeType, text: contentText },
          },
        },
      ],
    },
  };
}

describe("HAR redaction reaches nested bodies", () => {
  test("redacts Password inside a JSON response body", () => {
    const { redactedText } = prepareRedactedHarText(
      har(JSON.stringify({ GENERAL: { Password: "hunter2", AgentId: 7 } })),
    );
    expect(redactedText).not.toContain("hunter2");
    expect(redactedText).toContain(PRODUCTION_PASSWORD_SENTINEL);
    expect(sweepRedactedCaptureText(redactedText)).toEqual([]);
  });

  test("redacts a form-encoded body", () => {
    const { redactedText } = prepareRedactedHarText(
      har(
        "AgentId=7&Password=hunter2&domain=desk",
        "application/x-www-form-urlencoded",
      ),
    );
    expect(redactedText).not.toContain("hunter2");
    expect(redactedText).toContain(`Password=${PRODUCTION_PASSWORD_SENTINEL}`);
  });

  test("redacts PCI cardholder fields in a body", () => {
    const { redactedText } = prepareRedactedHarText(
      har(JSON.stringify({ GENERAL: { CCNumber: "4111111111111111" } })),
    );
    expect(redactedText).not.toContain("4111111111111111");
    expect(sweepRedactedCaptureText(redactedText)).toEqual([]);
  });

  test("redacts a HAR header pair, where the key is the neighbour", () => {
    const source = har("{}");
    source.log.entries[0]!.request.headers = [
      { name: "cookie", value: "cf_clearance=abc123; __cf_bm=def456" },
      { name: "authorization", value: "Bearer abc.def.ghi" },
    ] as { name: string; value: string }[];
    const { redactedText } = prepareRedactedHarText(source);
    expect(redactedText).not.toContain("abc123");
    expect(redactedText).not.toContain("abc.def.ghi");
    expect(sweepRedactedCaptureText(redactedText)).toEqual([]);
  });

  test("redacts a postData params pair", () => {
    const source = har("{}");
    (source.log.entries[0]!.request as { postData?: unknown }).postData = {
      mimeType: "application/x-www-form-urlencoded",
      params: [{ name: "Password", value: "hunter2" }],
    };
    const { redactedText } = prepareRedactedHarText(source);
    expect(redactedText).not.toContain("hunter2");
    expect(redactedText).toContain(PRODUCTION_PASSWORD_SENTINEL);
  });

  test("a clean HAR is serialized unchanged", () => {
    const clean = har(JSON.stringify({ GENERAL: { AgentId: 7 } }));
    expect(prepareRedactedHarText(clean).redactedText).toBe(
      `${JSON.stringify(clean, null, 2)}\n`,
    );
  });
});

describe("HAR byte accounting", () => {
  test("bytes counts UTF-8 bytes, not UTF-16 code units", () => {
    const { redactedText, bytes } = prepareRedactedHarText(
      har(JSON.stringify({ customer: "José Núñez", note: "… — ✓" })),
    );
    expect(bytes).toBe(new TextEncoder().encode(redactedText).byteLength);
    expect(bytes).toBeGreaterThan(redactedText.length);
  });
});

describe("redactHarJsonText", () => {
  test("is idempotent on already-redacted text", () => {
    const once = redactHarJsonText(
      '{"Password":"hunter2","CCNumber":"4111111111111111"}',
    );
    expect(redactHarJsonText(once)).toBe(once);
  });

  test("leaves an explicit zone-free clean body untouched", () => {
    const body = '{"AgentId":7,"NameFirst":"Ann"}';
    expect(redactHarJsonText(body)).toBe(
      '{"AgentId":7,"NameFirst":"[REDACTED]"}',
    );
  });
});

describe("sweep is not fooled by escaping", () => {
  test("flags a raw password one escape level down", () => {
    const text = JSON.stringify({
      log: {
        entries: [
          { response: { content: { text: '{"Password":"hunter2"}' } } },
        ],
      },
    });
    expect(text).toContain('\\"Password\\"');
    expect(
      sweepRedactedCaptureText(text).some((v) => v.code === "password_leak"),
    ).toBe(true);
  });

  test("accepts the sentinel at the same depth", () => {
    const text = JSON.stringify({
      log: {
        entries: [
          {
            response: {
              content: {
                text: `{"Password":"${PRODUCTION_PASSWORD_SENTINEL}"}`,
              },
            },
          },
        ],
      },
    });
    expect(sweepRedactedCaptureText(text)).toEqual([]);
  });
});
