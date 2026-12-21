/**
 * @file src/lib/wire_html_decode.ts
 * @description Bounded 2-pass HTML entity decoder for wire transport deserialization.
 * Execute BEFORE splitting G<id> payloads on ';' or '#' delimiters.
 */

const MAX_ENTITY_PASSES = 2;
const MIN_PRINTABLE_CP = 0x20;
const MAX_UNICODE_CP = 0x10_ffff;
const SURROGATE_MIN = 0xd800;
const SURROGATE_MAX = 0xdfff;
const RADIX_DEC = 10;
const RADIX_HEX = 16;

const ENTITY_RE = /&(?:#(\d+)|#x([0-9a-fA-F]+)|([a-zA-Z0-9]+));/g;

// Minimal static table for double-encoded sportsbook wire names & fractional lines
const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  apos: "'",
  quot: '"',
  lt: "<",
  gt: ">",
  nbsp: " ",
  frac12: "½",
  ccedil: "ç",
  Ccedil: "Ç",
  eacute: "é",
  Eacute: "É",
  egrave: "è",
  aacute: "á",
  iacute: "í",
  oacute: "ó",
  uacute: "ú",
  ntilde: "ñ",
  Ntilde: "Ñ",
  ouml: "ö",
  Ouml: "Ö",
  uuml: "ü",
  Uuml: "Ü",
  aring: "å",
  oslash: "ø",
};

function decodeSinglePass(input: string): string {
  if (!input.includes("&")) return input;

  return input.replace(
    ENTITY_RE,
    (match: string, dec?: string, hex?: string, named?: string): string => {
      if (dec !== undefined || hex !== undefined) {
        const cp =
          dec !== undefined
            ? Number.parseInt(dec, RADIX_DEC)
            : Number.parseInt(hex!, RADIX_HEX);
        const valid =
          cp >= MIN_PRINTABLE_CP &&
          cp <= MAX_UNICODE_CP &&
          (cp < SURROGATE_MIN || cp > SURROGATE_MAX);
        return valid ? String.fromCodePoint(cp) : match;
      }
      if (named !== undefined && Object.hasOwn(NAMED_ENTITIES, named)) {
        return NAMED_ENTITIES[named]!;
      }
      return match;
    },
  );
}

/**
 * Bounded 2-pass wire transport decoder.
 * Execute BEFORE splitting G<id> payloads on ';' or '#' delimiters.
 */
export function decodeWireEntities2Pass(raw: string): string {
  let current = raw;
  for (let pass = 0; pass < MAX_ENTITY_PASSES; pass++) {
    const next = decodeSinglePass(current);
    if (next === current) break;
    current = next;
  }
  return current;
}
