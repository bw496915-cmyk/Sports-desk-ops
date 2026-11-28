/**
 * @file lib/onepassword_item_template.ts
 * @description The repo-owned subset of a 1Password item template: parse the
 * checked-in JSON, fill field values by id, and redact values from CLI errors.
 *
 * The template is untrusted input at the file boundary, so it is parsed once
 * here instead of being cast to an interface.
 */

export type OnePasswordFieldType = "STRING" | "CONCEALED";

export interface OnePasswordItemField {
  readonly id: string;
  readonly type: OnePasswordFieldType;
  readonly label: string;
  readonly value: string;
}

export interface OnePasswordItemTemplate {
  readonly title: string;
  readonly category: string;
  readonly fields: readonly OnePasswordItemField[];
}

export type OnePasswordFieldValues = Readonly<Record<string, string>>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFieldType(value: unknown): value is OnePasswordFieldType {
  return value === "STRING" || value === "CONCEALED";
}

function stringAt(
  record: Record<string, unknown>,
  key: string,
  where: string,
): string {
  const value = record[key];
  if (typeof value !== "string") {
    throw new Error(`${where}.${key}: expected a string`);
  }
  return value;
}

/** Parse and validate a 1Password item template read from disk. */
export function parseItemTemplate(value: unknown): OnePasswordItemTemplate {
  if (!isRecord(value)) throw new Error("template: expected an object");
  const title = stringAt(value, "title", "template");
  const category = stringAt(value, "category", "template");
  if (title.trim() === "") throw new Error("template.title: must not be empty");
  if (category.trim() === "") {
    throw new Error("template.category: must not be empty");
  }
  if (!Array.isArray(value.fields)) {
    throw new Error("template.fields: expected an array");
  }
  const seen = new Set<string>();
  const fields = value.fields.map((field, index) => {
    const where = `template.fields[${index}]`;
    if (!isRecord(field)) throw new Error(`${where}: expected an object`);
    const id = stringAt(field, "id", where);
    const label = stringAt(field, "label", where);
    const type = field.type;
    if (!isFieldType(type)) {
      throw new Error(`${where}.type: expected STRING or CONCEALED`);
    }
    if (id.trim() === "") throw new Error(`${where}.id: must not be empty`);
    if (seen.has(id)) throw new Error(`${where}.id: duplicate "${id}"`);
    seen.add(id);
    return { id, type, label, value: stringAt(field, "value", where) };
  });
  return { title, category, fields };
}

/**
 * Fill fields by id; a missing or blank value leaves the template's value in
 * place so an optional field is never blanked by accident.
 */
export function fillItemTemplate(
  template: OnePasswordItemTemplate,
  values: OnePasswordFieldValues,
): OnePasswordItemTemplate {
  return {
    ...template,
    fields: template.fields.map((field) => {
      const supplied = values[field.id]?.trim();
      return supplied === undefined || supplied === ""
        ? field
        : { ...field, value: supplied };
    }),
  };
}

/** Drop fields with no value, so a create never writes empty secrets. */
export function withNonEmptyFields(
  template: OnePasswordItemTemplate,
): OnePasswordItemTemplate {
  return {
    ...template,
    fields: template.fields.filter((field) => field.value.trim() !== ""),
  };
}

/**
 * Replace known secret values in text that is about to be printed. Longest
 * first so one secret that contains another cannot leave a fragment behind.
 */
export function redactSecrets(
  text: string,
  secrets: readonly string[],
): string {
  const ordered = [...new Set(secrets.map((secret) => secret.trim()))]
    .filter((secret) => secret.length >= 4)
    .sort((a, b) => b.length - a.length);
  let redacted = text;
  for (const secret of ordered) {
    redacted = redacted.replaceAll(secret, "[redacted]");
  }
  return redacted;
}
