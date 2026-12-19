#!/usr/bin/env bun
/**
 * Parse an XML document and print the tree as JSON, or serialize it back to XML.
 *
 *   bun run xml:parse <file|- for stdin>             # compact Document as JSON
 *   bun run xml:parse <file|-> --tree                # full Node/Document as JSON
 *   bun run xml:parse <file|-> --xml [--indent 2]    # full tree back to XML
 *
 * Input is passed to Bun.XML as bytes, so a BOM or the `<?xml encoding …?>`
 * declaration selects UTF-8, UTF-16 or ISO-8859-1 the way the XML spec requires.
 * --xml is the writer path: it drops the XML/DOCTYPE declaration and re-escapes
 * text, so it is for inspection/round-trips, not for byte-identical archives.
 */
import { parseXmlBytes } from "../src/lib/xml_ingest_preflight.ts";

const HELP = [
  "Usage: xml-parse <file|- for stdin> [--tree | --xml [--indent 0..10]]",
  "",
  "  <file>      XML file path; `-` reads stdin",
  "  --tree      full Node/Document tree as JSON (default: compact Document)",
  "  --xml       serialize the parsed tree back to XML",
  "  --indent N  indent for --xml, 0..10",
  "  -h, --help  this help",
  "",
  "Input is passed to Bun.XML as bytes; a BOM or <?xml encoding?> selects the encoding.",
  "",
  "Example:",
  "  bun run xml:parse ./feed.xml",
  "  printf '<a>1</a>' | bun run xml:parse -",
].join("\n");

function usage(message?: string): number {
  if (message !== undefined) console.error(`xml-parse: ${message}`);
  console.error(
    "Usage: xml-parse <file|- for stdin> [--tree | --xml [--indent 0..10]]\n  bun run xml:parse ./feed.xml",
  );
  return 1;
}

/** File or stdin parser. Returns a process exit code and does not exit itself. */
export async function parseXmlCli(argv: readonly string[]): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  const file = argv[0];
  const tree = argv.includes("--tree");
  const xml = argv.includes("--xml");
  const indentAt = argv.indexOf("--indent");
  const indentRaw = indentAt >= 0 ? argv[indentAt + 1] : undefined;

  if (!file) return usage();
  if (file.startsWith("-") && file !== "-") {
    return usage(`unknown argument: ${file}`);
  }
  if (tree && xml) return usage("--tree and --xml are mutually exclusive");
  let indent: number | undefined;
  if (indentAt >= 0) {
    if (!xml) return usage("--indent requires --xml");
    if (indentRaw === undefined || !/^\d+$/.test(indentRaw)) {
      return usage("--indent needs an integer 0..10");
    }
    indent = Number(indentRaw);
    if (indent > 10) return usage("--indent needs an integer 0..10");
  }

  const input =
    file === "-" ? await Bun.stdin.bytes() : await Bun.file(file).bytes();
  try {
    const parsed =
      tree || xml
        ? parseXmlBytes(input, { compact: false })
        : parseXmlBytes(input);
    if (xml) {
      const serialized = Bun.XML.stringify(parsed, null, indent);
      if (serialized === undefined) {
        throw new Error("XML.stringify returned undefined");
      }
      console.log(serialized);
    } else {
      console.log(JSON.stringify(parsed, null, 2));
    }
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`xml-parse: ${message}`);
    return 1;
  }
}

if (import.meta.main) {
  void parseXmlCli(Bun.argv.slice(2)).then((code) => {
    process.exit(code);
  });
}
