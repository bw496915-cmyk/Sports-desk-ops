export type CapturedError = { name: string; message: string };

export type BunXmlSnapshot = {
  r2WindowNode: Bun.XML.Node;
  r2WindowCompact: Bun.XML.Document;
  uint16Node: Bun.XML.Node;
  sharedNode: Bun.XML.Node;
  compactKeyOrder: Bun.XML.Document;
  cdataCompact: Bun.XML.Document;
  cdataNode: Bun.XML.Node;
  attrNormalization: Bun.XML.Document;
  piEmpty: Bun.XML.Node;
  compactDocumentTrap: string;
  strictBoolean: CapturedError;
  singleChild: CapturedError;
  bomConflict: CapturedError;
  unknownKeyNode: Bun.XML.Node;
};

// `Bun.version` and `process.versions.bun` are package_json_version: they carry build suffixes
// such as "-debug" but never the canary tag. Only the CLI prints the full identity, and
// `process.execPath` under `bun test` is the Bun binary, so spawn once and cache it.
let cachedBunKey: string | undefined;

export function bunVersionKey(): string {
  if (cachedBunKey) return cachedBunKey;
  // Pin Bun.spawnSync (not node:child_process.spawnSync): the key must come from the Bun
  // binary and the Bun option semantics, not the Node compatibility layer.
  const result = Bun.spawnSync([process.execPath, "--revision"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.toString() || "bun --revision failed");
  }
  const key = result.stdout.toString().trim();
  if (!key) throw new Error("empty bun --revision output");
  cachedBunKey = key;
  return key;
}

/** An R2 body inside a larger buffer: only the window is valid XML. */
export function r2BodyWindow(): { all: Uint8Array; view: Uint8Array } {
  const body = '<a x="1">t<b/>u</a>';
  const prefix = new TextEncoder().encode("HEADER");
  const suffix = new TextEncoder().encode("TAIL<<<");
  const all = new Uint8Array(prefix.length + body.length + suffix.length);
  all.set(prefix, 0);
  all.set(new TextEncoder().encode(body), prefix.length);
  all.set(suffix, prefix.length + body.length);
  return {
    all,
    view: all.subarray(prefix.length, prefix.length + body.length),
  };
}

function captureError(run: () => unknown): CapturedError {
  try {
    run();
    return { name: "NO_ERROR", message: "" };
  } catch (error) {
    return error instanceof Error
      ? { name: error.name, message: error.message }
      : { name: typeof error, message: String(error) };
  }
}

/** The snapshot-worthy Bun.XML surface for the current build. */
export function currentSnapshot(): BunXmlSnapshot {
  const { view } = r2BodyWindow();
  const utf16 = new Uint8Array([
    0xff,
    0xfe,
    ...Buffer.from("<a>é</a>", "utf16le"),
  ]);
  const shared = new SharedArrayBuffer(utf16.length);
  new Uint8Array(shared).set(utf16);
  const compactDocumentTrap = Bun.XML.stringify({ name: "a" });
  if (compactDocumentTrap === undefined) {
    throw new Error("XML.stringify({ name: 'a' }) returned undefined");
  }

  return {
    r2WindowNode: Bun.XML.parse(view, { compact: false }),
    r2WindowCompact: Bun.XML.parse(view) as Bun.XML.Document,
    uint16Node: Bun.XML.parse(new Uint16Array(utf16.buffer.slice(0)), {
      compact: false,
    }),
    sharedNode: Bun.XML.parse(shared, { compact: false }),
    compactKeyOrder: Bun.XML.parse(
      '<r z="1"><b>2</b>text<a>3</a></r>',
    ) as Bun.XML.Document,
    cdataCompact: Bun.XML.parse("<a>one<![CDATA[two]]>three</a>"),
    cdataNode: Bun.XML.parse("<a>one<![CDATA[two]]>three</a>", {
      compact: false,
    }),
    attrNormalization: Bun.XML.parse('<a x="1\n2\t3"/>'),
    piEmpty: Bun.XML.parse("<a><?go?></a>", { compact: false }),
    compactDocumentTrap,
    strictBoolean: captureError(() =>
      Bun.XML.parse("<a>1</a>", { compact: 1 } as unknown as {
        compact: boolean;
      }),
    ),
    singleChild: captureError(() =>
      Bun.XML.stringify({ name: "a", children: { name: "b" } } as never),
    ),
    bomConflict: captureError(() =>
      Bun.XML.parse(
        new Uint8Array([
          0xff,
          0xfe,
          ...Buffer.from(
            '<?xml version="1.0" encoding="UTF-8"?><a>é</a>',
            "utf16le",
          ),
        ]),
      ),
    ),
    unknownKeyNode: Bun.XML.parse("<a>1</a>", {
      compact: false,
      extra: true,
    } as { compact: false }),
  };
}
