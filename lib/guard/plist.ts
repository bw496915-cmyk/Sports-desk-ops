/**
 * Apple UTI declarations, generated from the TOML registry.
 *
 * A property list dict is an ordered sequence of `<key>` then value elements. A plain object
 * serializer cannot express that (the key would become an element *name*), so this module builds
 * Bun's XML tree shape (`{ name, attributes, children }`) explicitly and lets `Bun.XML.stringify`
 * escape the text. `Bun.XML.parse` is then used as the validation pass: it is strict, so a
 * malformed declaration fails the build instead of an App Store submission.
 *
 * The document also carries the whole-source digest, binding the declarations to the exact
 * TOML + YAML model that produced them.
 */

import { XML } from "bun";

import type { GuardConfig, UtiType } from "./config.ts";
import { GuardPlistError } from "./errors.ts";

export const UTI_PLIST_PATH = "apple/UTExportedTypeDeclarations.plist";
export const SOURCE_DIGEST_KEY = "SportsDeskSourceDigest";

const SOURCE_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

export interface XmlElement {
  readonly name: string;
  readonly attributes: Readonly<Record<string, string>>;
  readonly children: ReadonlyArray<XmlElement | string>;
}

function element(
  name: string,
  children: ReadonlyArray<XmlElement | string> = [],
  attributes: Readonly<Record<string, string>> = {},
): XmlElement {
  return { name, attributes, children: [...children] };
}

function textElement(name: string, value: string): XmlElement {
  return element(name, [value]);
}

function dict(pairs: ReadonlyArray<readonly [string, XmlElement]>): XmlElement {
  const children: Array<XmlElement | string> = [];
  for (const [key, value] of pairs) {
    children.push(textElement("key", key), value);
  }
  return element("dict", children);
}

function declaration(type: UtiType): XmlElement {
  return dict([
    ["UTTypeIdentifier", textElement("string", type.uti)],
    ["UTTypeDescription", textElement("string", type.description ?? type.id)],
    [
      "UTTypeConformsTo",
      element("array", [textElement("string", type.conforms)]),
    ],
    [
      "UTTypeTagSpecification",
      dict([
        ["public.mime-type", textElement("string", type.mime)],
        [
          "public.filename-extension",
          element("array", [textElement("string", "json")]),
        ],
      ]),
    ],
  ]);
}

/** Build a complete plist document. Pure: the caller decides where it is written. */
export function buildUtiPlist(
  config: GuardConfig,
  sourceDigest: string,
): string {
  if (!SOURCE_DIGEST_PATTERN.test(sourceDigest)) {
    throw new GuardPlistError(
      `source digest must look like sha256:<64 hex>, got "${sourceDigest}"`,
    );
  }
  const declarations = config.utiTypes.map(declaration);
  const root = element(
    "plist",
    [
      dict([
        [SOURCE_DIGEST_KEY, textElement("string", sourceDigest)],
        ["UTExportedTypeDeclarations", element("array", declarations)],
      ]),
    ],
    {
      version: "1.0",
    },
  );
  const body = XML.stringify(root);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    body,
    "",
  ].join("\n");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toElement(value: unknown, where: string): XmlElement {
  if (!isRecord(value))
    throw new GuardPlistError(`${where}: expected an XML element`);
  const name = value["name"];
  const rawAttributes = value["attributes"];
  const rawChildren = value["children"];
  if (typeof name !== "string" || !Array.isArray(rawChildren)) {
    throw new GuardPlistError(`${where}: not a parsed XML element`);
  }

  const attributes: Record<string, string> = {};
  if (isRecord(rawAttributes)) {
    for (const [key, attribute] of Object.entries(rawAttributes)) {
      if (typeof attribute !== "string") {
        throw new GuardPlistError(
          `${where}: attribute "${key}" is not a string`,
        );
      }
      attributes[key] = attribute;
    }
  }

  const children = rawChildren.map((child, index) =>
    typeof child === "string"
      ? child
      : toElement(child, `${where}/${name}[${index}]`),
  );
  return { name, attributes, children };
}

function childElements(parent: XmlElement): XmlElement[] {
  return parent.children.filter(
    (child): child is XmlElement => typeof child !== "string",
  );
}

function textOf(parent: XmlElement, where: string): string {
  const only = parent.children[0];
  if (parent.children.length !== 1 || typeof only !== "string") {
    throw new GuardPlistError(
      `${where}: <${parent.name}> must contain exactly one text value`,
    );
  }
  return only;
}

function stringArray(parent: XmlElement, where: string): string[] {
  if (parent.name !== "array")
    throw new GuardPlistError(`${where}: expected <array>`);
  return childElements(parent).map((child, index) => {
    if (child.name !== "string") {
      throw new GuardPlistError(`${where}[${index}]: expected <string>`);
    }
    return textOf(child, `${where}[${index}]`);
  });
}

function dictEntries(
  parent: XmlElement,
  where: string,
): Map<string, XmlElement> {
  if (parent.name !== "dict")
    throw new GuardPlistError(`${where}: expected <dict>`);
  const entries = new Map<string, XmlElement>();
  const children = parent.children;
  if (children.length % 2 !== 0) {
    throw new GuardPlistError(`${where}: a plist <dict> needs key/value pairs`);
  }
  for (let index = 0; index < children.length; index += 2) {
    const keyElement = children[index];
    const valueElement = children[index + 1];
    if (keyElement === undefined || valueElement === undefined) {
      throw new GuardPlistError(`${where}: truncated <dict> entry`);
    }
    if (typeof keyElement === "string" || keyElement.name !== "key") {
      throw new GuardPlistError(
        `${where}: entry ${index / 2} does not start with <key>`,
      );
    }
    if (typeof valueElement === "string") {
      throw new GuardPlistError(
        `${where}: key "${textOf(keyElement, where)}" has no value element`,
      );
    }
    const key = textOf(keyElement, where);
    if (entries.has(key))
      throw new GuardPlistError(`${where}: duplicate key "${key}"`);
    entries.set(key, valueElement);
  }
  return entries;
}

function required(
  entries: Map<string, XmlElement>,
  key: string,
  where: string,
): XmlElement {
  const value = entries.get(key);
  if (value === undefined)
    throw new GuardPlistError(`${where}: missing key "${key}"`);
  return value;
}

/**
 * Parse and semantically validate a generated plist against the registry. This is stricter than
 * well-formedness: identifiers, MIME types, conformance and extensions must match the TOML model.
 */
export function assertUtiPlist(
  xml: string,
  config: GuardConfig,
  expectedDigest: string,
): XmlElement {
  let parsed: unknown;
  try {
    parsed = XML.parse(xml, { compact: false });
  } catch (cause) {
    throw new GuardPlistError("UTI plist is not well-formed XML", { cause });
  }

  const root = toElement(parsed, "plist");
  if (root.name !== "plist")
    throw new GuardPlistError(`plist root is <${root.name}>, expected <plist>`);
  if (root.attributes["version"] !== "1.0") {
    throw new GuardPlistError('plist root must declare version="1.0"');
  }

  const topDict = childElements(root)[0];
  if (topDict === undefined)
    throw new GuardPlistError("plist has no top-level <dict>");
  const top = dictEntries(topDict, "plist");

  const digestElement = required(top, SOURCE_DIGEST_KEY, "plist");
  const digest = textOf(digestElement, `plist.${SOURCE_DIGEST_KEY}`);
  if (!SOURCE_DIGEST_PATTERN.test(digest)) {
    throw new GuardPlistError(
      `plist source digest must look like sha256:<64 hex>, got "${digest}"`,
    );
  }
  if (digest !== expectedDigest) {
    throw new GuardPlistError(
      `plist source digest is "${digest}", expected "${expectedDigest}"`,
    );
  }

  const declarationsElement = required(
    top,
    "UTExportedTypeDeclarations",
    "plist",
  );
  if (declarationsElement.name !== "array") {
    throw new GuardPlistError("UTExportedTypeDeclarations must be an <array>");
  }

  const expected = new Map<string, UtiType>(
    config.utiTypes.map((type) => [type.uti, type]),
  );
  const declarations = childElements(declarationsElement);
  const seen = new Set<string>();

  for (const [index, declarationElement] of declarations.entries()) {
    const where = `UTExportedTypeDeclarations[${index}]`;
    const entries = dictEntries(declarationElement, where);

    const identifier = textOf(
      required(entries, "UTTypeIdentifier", where),
      `${where}.UTTypeIdentifier`,
    );
    const type = expected.get(identifier);
    if (type === undefined) {
      throw new GuardPlistError(
        `${where}: "${identifier}" is not declared in config/guard.toml`,
      );
    }
    if (seen.has(identifier))
      throw new GuardPlistError(
        `${where}: duplicate declaration "${identifier}"`,
      );
    seen.add(identifier);

    const description = textOf(
      required(entries, "UTTypeDescription", where),
      `${where}.UTTypeDescription`,
    );
    if (description.trim().length === 0)
      throw new GuardPlistError(`${where}: empty description`);

    const conforms = stringArray(
      required(entries, "UTTypeConformsTo", where),
      `${where}.UTTypeConformsTo`,
    );
    if (!conforms.includes(type.conforms)) {
      throw new GuardPlistError(
        `${where}: UTTypeConformsTo ${JSON.stringify(conforms)} does not include "${type.conforms}"`,
      );
    }

    const tagSpecification = dictEntries(
      required(entries, "UTTypeTagSpecification", where),
      `${where}.UTTypeTagSpecification`,
    );
    const mime = textOf(
      required(tagSpecification, "public.mime-type", where),
      `${where}.public.mime-type`,
    );
    if (mime !== type.mime) {
      throw new GuardPlistError(
        `${where}: public.mime-type is "${mime}", config declares "${type.mime}"`,
      );
    }
    const extensions = stringArray(
      required(tagSpecification, "public.filename-extension", where),
      `${where}.public.filename-extension`,
    );
    if (!extensions.includes("json")) {
      throw new GuardPlistError(
        `${where}: public.filename-extension must include "json"`,
      );
    }
  }

  if (seen.size !== expected.size) {
    const missing = [...expected.keys()].filter(
      (identifier) => !seen.has(identifier),
    );
    throw new GuardPlistError(
      `plist is missing declarations for: ${missing.join(", ")}`,
    );
  }

  return root;
}
