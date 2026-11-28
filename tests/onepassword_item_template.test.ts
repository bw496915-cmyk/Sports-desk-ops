import { describe, expect, test } from "bun:test";

import {
  fillItemTemplate,
  parseItemTemplate,
  redactSecrets,
  withNonEmptyFields,
} from "../lib/onepassword_item_template.ts";

const TEMPLATE_PATH =
  "infra/onepassword/com.bookdeskops.telegram.template.json";

const SAMPLE = {
  title: "com.bookdeskops.telegram",
  category: "API_CREDENTIAL",
  fields: [
    { id: "bot-token", type: "CONCEALED", label: "bot-token", value: "" },
    { id: "chat-id", type: "STRING", label: "chat-id", value: "" },
  ],
} as const;

describe("parseItemTemplate", () => {
  test("parses the checked-in Telegram template", async () => {
    const template = parseItemTemplate(await Bun.file(TEMPLATE_PATH).json());
    expect(template.title).toBe("com.bookdeskops.telegram");
    expect(template.category).toBe("API_CREDENTIAL");
    expect(template.fields.map((field) => field.id)).toEqual([
      "bot-token",
      "chat-id",
      "webhook-secret",
      "webhook-url",
      "miniapp-url",
    ]);
  });

  test("rejects duplicate field ids and unknown types", () => {
    expect(() =>
      parseItemTemplate({
        ...SAMPLE,
        fields: [SAMPLE.fields[0], SAMPLE.fields[0]],
      }),
    ).toThrow(/duplicate/);
    expect(() =>
      parseItemTemplate({
        ...SAMPLE,
        fields: [{ ...SAMPLE.fields[0], type: "PASSWORD" }],
      }),
    ).toThrow(/STRING or CONCEALED/);
  });

  test("rejects a missing title", () => {
    expect(() => parseItemTemplate({ ...SAMPLE, title: undefined })).toThrow(
      /title/,
    );
  });
});

describe("fillItemTemplate", () => {
  test("fills by id, trims, and leaves unsupplied fields alone", () => {
    const filled = fillItemTemplate(parseItemTemplate(SAMPLE), {
      "bot-token": " 123:abc ",
    });
    expect(filled.fields[0]?.value).toBe("123:abc");
    expect(filled.fields[1]?.value).toBe("");
  });

  test("does not blank a value already in the template", () => {
    const template = parseItemTemplate({
      ...SAMPLE,
      fields: [{ ...SAMPLE.fields[0], value: "keep" }],
    });
    expect(fillItemTemplate(template, {}).fields[0]?.value).toBe("keep");
  });
});

describe("withNonEmptyFields", () => {
  test("drops blank fields so create never writes an empty secret", () => {
    const template = withNonEmptyFields(
      fillItemTemplate(parseItemTemplate(SAMPLE), { "chat-id": "42" }),
    );
    expect(template.fields.map((field) => field.id)).toEqual(["chat-id"]);
  });
});

describe("redactSecrets", () => {
  test("redacts longest first and ignores short values", () => {
    expect(
      redactSecrets("value abcd1234 then abcd and abc", [
        "abcd",
        "abcd1234",
        "abc",
      ]),
    ).toBe("value [redacted] then [redacted] and abc");
  });
});
