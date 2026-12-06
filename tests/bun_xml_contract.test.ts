import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import rssFixture from "./fixtures/bun-xml-golden-ast/rss-multi-item-channel-semver.xml";
import bunRss from "./fixtures/bun-rss-channel.synthetic.xml";
import {
  bunVersionKey,
  currentSnapshot,
  r2BodyWindow,
  type BunXmlSnapshot,
} from "./support/bun_xml_snapshot";

/**
 * Pins the documented `Bun.XML` contract the ingestion paths depend on: the two result shapes,
 * internal vs external entities, byte decoding, and the `parse(stringify(x))` round-trip.
 *
 * The replay hashes use `{ compact: false }`, while the parse endpoints and F402 helpers use the
 * compact shape; a Bun change to either is a data-contract change, not a cosmetic one.
 *
 * Measured on 1.4.5+a7733435c and 1.4.6-canary.1+fc61a737b. The windowed-view and option outputs
 * are recorded in bench/snapshots/bun-xml-window-parse.json; the snapshot test asserts only the
 * version that file records, so drift is attributable to a build instead of "the canary moved".
 */

const FULL_BUN_VERSION = bunVersionKey();

const WINDOW_SNAPSHOT = JSON.parse(
  readFileSync(
    join(
      import.meta.dir,
      "..",
      "bench",
      "snapshots",
      "bun-xml-window-parse.json",
    ),
    "utf8",
  ),
) as { versions: Record<string, BunXmlSnapshot | undefined> };
const RECORDED_WINDOW = WINDOW_SNAPSHOT.versions[FULL_BUN_VERSION];

function serialize(value: Bun.XML.Document | Bun.XML.NodeInput): string {
  const text = Bun.XML.stringify(value);
  if (text === undefined) throw new Error("XML.stringify returned undefined");
  return text;
}

describe("Bun.XML contract", () => {
  test("compact shape keeps attributes, repeated children and #text", () => {
    expect(
      Bun.XML.parse(
        `<order id="A1"><item sku="x">Tea</item><item sku="y">Mug</item><paid/></order>`,
      ),
    ).toEqual({
      order: {
        "@id": "A1",
        item: [
          { "@sku": "x", "#text": "Tea" },
          { "@sku": "y", "#text": "Mug" },
        ],
        paid: "",
      },
    });

    // Text runs concatenate; layout-only whitespace between elements is dropped.
    expect(Bun.XML.parse("<p>Hello <b>world</b>!  </p>")).toEqual({
      p: { "#text": "Hello !  ", b: "world" },
    });
    // Attribute-value normalization folds tab/newline into spaces.
    expect(Bun.XML.parse(`<a x="1\t2\n3"/>`)).toEqual({
      a: { "@x": "1 2 3" },
    });
  });

  test("compact keys follow first appearance and drop comments/PIs", () => {
    const doc = Bun.XML.parse(`<r a="1"><x/><y/><x/><z/></r>`) as {
      r: Record<string, unknown>;
    };
    // Duplicate child names collapse to one array-valued key at first appearance; document
    // order is otherwise preserved and attributes come first.
    expect(Object.keys(doc.r)).toEqual(["@a", "x", "y", "z"]);
    expect(Bun.XML.parse(`<p>a<!--x-->b<?go?></p>`)).toEqual({ p: "ab" });
  });

  test("parse returns the documented Document/Node types", () => {
    const compact: Bun.XML.Document = Bun.XML.parse("<a>1</a>");
    const full: Bun.XML.Node = Bun.XML.parse("<a>1</a>", {
      compact: false,
    });
    expect(compact).toEqual({ a: "1" });
    expect(full.name).toBe("a");
  });

  test("importing .xml evaluates to the compact Document", async () => {
    const path = join(
      import.meta.dir,
      "fixtures/bun-xml-golden-ast/rss-multi-item-channel-semver.xml",
    );
    expect(rssFixture).toEqual(Bun.XML.parse(await Bun.file(path).text()));
  });

  test("the dated live RSS snapshot matches its recorded hash", async () => {
    const base = join(
      import.meta.dir,
      "fixtures",
      "bun-rss-channel.2026-12-06",
    );
    const bytes = await Bun.file(`${base}.xml`).bytes();
    const recorded = (await Bun.file(`${base}.sha256`).text()).trim();
    const hash = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
    expect(hash).toBe(recorded);

    const doc = Bun.XML.parse(bytes) as unknown as {
      rss: {
        channel: {
          title: string;
          lastBuildDate: string;
          pubDate: string;
          item: Array<{ title: string; description: string; pubDate: string }>;
        };
      };
    };
    expect(doc.rss.channel.title).toBe("bun.com");
    expect(doc.rss.channel.lastBuildDate).toBe("Sun, 06 Dec 2026 03:47:59 GMT");
    expect(doc.rss.channel.pubDate).toBe("Sun, 06 Dec 2026 03:47:59 GMT");
    expect(doc.rss.channel.item).toHaveLength(182);
    expect(doc.rss.channel.item[0]).toMatchObject({
      title: "Bun v1.4.5",
      description:
        "This is a security release. It updates lsquic, c-ares, SQLite, llhttp and BoringSSL.",
      pubDate: "Thu, 19 Nov 2026 07:10:25 GMT",
    });
  });

  test("a bun.com RSS channel keeps prefixed names and expands entities", async () => {
    const path = join(
      import.meta.dir,
      "fixtures/bun-rss-channel.synthetic.xml",
    );
    const bytes = await Bun.file(path).bytes();
    const text = await Bun.file(path).text();
    const compact = Bun.XML.parse(bytes);
    expect(Bun.XML.parse(text)).toEqual(compact);
    expect(bunRss).toEqual(compact);
    const imported: object =
      await import("./fixtures/bun-rss-channel.synthetic.xml");
    expect(Reflect.get(imported, "rss")).toEqual(compact.rss);

    expect(compact).toEqual({
      rss: {
        "@version": "2.0",
        "@xmlns:atom": "http://www.w3.org/2005/Atom",
        channel: {
          title: "bun.com",
          link: "https://bun.com",
          description: "A fast all-in-one JavaScript runtime and toolkit",
          language: "en-us",
          "atom:link": {
            "@href": "http://bun.com/rss.xml",
            "@rel": "self",
            "@type": "application/rss+xml",
          },
          ttl: "60",
          item: [
            {
              title: "Bun v1.4.5",
              link: "https://bun.com/blog/bun-v1.4.5",
              guid: "https://bun.com/blog/bun-v1.4.5",
              description: "Why & how 'tarballs' <> ship",
              pubDate: "Thu, 19 Nov 2026 07:10:25 GMT",
            },
            {
              title: "Bun v0.1.1",
              link: "https://bun.com/blog/bun-v0.1.1",
              guid: "https://bun.com/blog/bun-v0.1.1",
              description: "Release notes for Bun v0.1.1",
              pubDate: "Tue, 05 Jul 2022 20:35:35 GMT",
            },
          ],
        },
      },
    });

    const tree = Bun.XML.parse(bytes, { compact: false });
    const channel = tree.children.find(
      (child): child is Bun.XML.Node =>
        typeof child !== "string" &&
        "name" in child &&
        child.name === "channel",
    );
    if (channel === undefined) throw new Error("missing channel");
    expect(channel.children[0]).toBe("\n  ");
    const fromTree = Bun.XML.stringify(tree);
    const fromCompact = Bun.XML.stringify(compact);
    expect(
      fromTree.startsWith(
        '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">\n<channel>\n',
      ),
    ).toBe(true);
    expect(fromTree).not.toBe(fromCompact);
    expect(fromCompact.startsWith("<?xml")).toBe(false);
    expect(Bun.XML.parse(fromTree)).toEqual(compact);
    expect(Bun.XML.parse(fromCompact)).toEqual(compact);
  });

  test("the full shape keeps document order, comments and processing instructions", () => {
    expect(
      Bun.XML.parse(`<p>Hello <b>world</b>!<!-- bye --><?go now?></p>`, {
        compact: false,
      }),
    ).toEqual({
      name: "p",
      attributes: {},
      children: [
        "Hello ",
        { name: "b", attributes: {}, children: ["world"] },
        "!",
        { comment: " bye " },
        { target: "go", data: "now" },
      ],
    });
  });

  test("internal entities expand, external entities are never read", () => {
    expect(
      Bun.XML.parse(
        `<!DOCTYPE note [<!ENTITY who "world">]><note>Hello &who;</note>`,
      ),
    ).toEqual({ note: "Hello world" });

    // XML 1.0 §4.1: an entity only an unread external DTD could declare stays literal.
    expect(
      Bun.XML.parse(
        `<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><foo>&xxe;</foo>`,
      ),
    ).toEqual({ foo: "&xxe;" });

    // An external DTD declaration is not read either: the document parses, the DTD is ignored.
    expect(
      Bun.XML.parse(`<!DOCTYPE foo SYSTEM "file:///etc/passwd"><foo/>`),
    ).toEqual({ foo: "" });
  });

  test("DTD attribute defaults, CDATA and namespace attributes", () => {
    expect(
      Bun.XML.parse(`<!DOCTYPE a [<!ATTLIST a x CDATA "d">]><a/>`),
    ).toEqual({ a: { "@x": "d" } });

    // CDATA and character references are expanded; adjacent text merges into one string.
    expect(Bun.XML.parse(`<p>a<![CDATA[<b>&]]>c&#233;</p>`)).toEqual({
      p: "a<b>&cé",
    });
    expect(
      Bun.XML.parse(`<p>a<![CDATA[<b>&]]>c&#233;</p>`, { compact: false }),
    ).toEqual({ name: "p", attributes: {}, children: ["a<b>&cé"] });

    // Namespace declarations are ordinary attributes; prefixes stay in the element name.
    expect(Bun.XML.parse(`<soap:Envelope xmlns:soap="urn:x"/>`)).toEqual({
      "soap:Envelope": { "@xmlns:soap": "urn:x" },
    });
  });

  test("entity amplification and nesting depth fail closed", () => {
    const entities = [`<!ENTITY e0 "x">`];
    for (let level = 1; level <= 6; level++) {
      entities.push(`<!ENTITY e${level} "${`&e${level - 1};`.repeat(10)}">`);
    }
    expect(() =>
      Bun.XML.parse(`<!DOCTYPE r [${entities.join("")}]><r>&e6;</r>`),
    ).toThrow(/amplification limit/);

    const deep = `${"<a>".repeat(50_000)}x${"</a>".repeat(50_000)}`;
    expect(() => Bun.XML.parse(deep)).toThrow(/call stack|too deeply/i);
  });

  test("bytes honor the BOM or the XML encoding declaration", () => {
    const encoder = new TextEncoder();
    const iso = new Uint8Array([
      ...encoder.encode(`<?xml version="1.0" encoding="ISO-8859-1"?><a>`),
      0xe9, // é in ISO-8859-1
      ...encoder.encode("</a>"),
    ]);
    expect(Bun.XML.parse(iso)).toEqual({ a: "é" });

    const utf16 = new Uint8Array([
      0xff,
      0xfe,
      ...new Uint8Array(Buffer.from("<a>é</a>", "utf16le")),
    ]);
    expect(Bun.XML.parse(utf16)).toEqual({ a: "é" });

    const le = Buffer.from("<a>é</a>", "utf16le");
    const utf16be = new Uint8Array(2 + le.length);
    utf16be[0] = 0xfe;
    utf16be[1] = 0xff;
    for (let i = 0; i < le.length; i += 2) {
      utf16be[2 + i] = le[i + 1] as number;
      utf16be[2 + i + 1] = le[i] as number;
    }
    expect(Bun.XML.parse(utf16be)).toEqual({ a: "é" });

    const unsupported = encoder.encode(
      `<?xml version="1.0" encoding="Shift_JIS"?><a>1</a>`,
    );
    expect(() => Bun.XML.parse(unsupported)).toThrow(/Unsupported encoding/);
  });

  test("parsing decoded text corrupts a declared non-UTF-8 document silently", async () => {
    // The trap the byte-decoding test above cannot show: `text()` resolves the
    // encoding by BOM/UTF-8 default before the prolog is read, so 0xE9 becomes
    // U+FFFD and Bun.XML.parse then accepts the mangled document without error.
    // Callers must hand the parser bytes — measured on 1.4.4, 2026-11-18.
    const dir = mkdtempSync(join(tmpdir(), "bun-xml-encoding-"));
    const path = join(dir, "latin1.xml");
    const iso = new Uint8Array([
      ...new TextEncoder().encode(
        `<?xml version="1.0" encoding="ISO-8859-1"?><venue name="Caf`,
      ),
      0xe9, // é in ISO-8859-1, invalid standalone in UTF-8
      ...new TextEncoder().encode(`"/>`),
    ]);
    await Bun.write(path, iso);

    const asText = await Bun.file(path).text();
    expect(asText.includes("\uFFFD")).toBe(true);
    // Silent: no throw, and the parser returns the replacement character.
    expect(JSON.stringify(Bun.XML.parse(asText))).toContain("\uFFFD");

    // The same document as bytes keeps the character.
    const asBytes = await Bun.file(path).bytes();
    expect(Bun.XML.parse(asBytes)).toEqual({ venue: { "@name": "Café" } });
  });

  test("parse accepts Blob, ArrayBuffer and DataView", () => {
    expect(Bun.XML.parse(new Blob(["<a>1</a>"]))).toEqual({ a: "1" });
    expect(Bun.XML.parse(new TextEncoder().encode("<a>2</a>").buffer)).toEqual({
      a: "2",
    });
    expect(
      Bun.XML.parse(new DataView(new TextEncoder().encode("<a>3</a>").buffer)),
    ).toEqual({ a: "3" });
  });

  test("parse(bytes, { compact: false }) honors a view's byteOffset for any TypedArray", () => {
    const bytes = new TextEncoder().encode('junk<a x="1">t<b/>u</a>');
    const view = bytes.subarray(4);
    const expected = {
      name: "a",
      attributes: { x: "1" },
      children: ["t", { name: "b", attributes: {}, children: [] }, "u"],
    };
    expect(Bun.XML.parse(view, { compact: false })).toEqual(expected);
    expect(
      Bun.XML.parse(
        new DataView(view.buffer, view.byteOffset, view.byteLength),
        { compact: false },
      ),
    ).toEqual(expected);
    expect(
      Bun.XML.parse(Buffer.from(bytes).subarray(4), { compact: false }),
    ).toEqual(expected);
    expect(
      Bun.XML.parse(
        new Int8Array(view.buffer, view.byteOffset, view.byteLength),
        { compact: false },
      ),
    ).toEqual(expected);

    const utf16 = new Uint8Array([
      0xff,
      0xfe,
      ...Buffer.from("<a>é</a>", "utf16le"),
    ]);
    const padded = new Uint8Array(16 + utf16.length);
    padded.set(utf16, 16);
    expect(
      Bun.XML.parse(new Uint16Array(padded.buffer, 16, utf16.length / 2), {
        compact: false,
      }),
    ).toEqual({ name: "a", attributes: {}, children: ["é"] });

    const shared = new SharedArrayBuffer(utf16.length);
    new Uint8Array(shared).set(utf16);
    expect(Bun.XML.parse(shared, { compact: false })).toEqual({
      name: "a",
      attributes: {},
      children: ["é"],
    });
  });

  test("compact must be a boolean; unknown options are ignored", () => {
    expect(() =>
      Bun.XML.parse("<a>1</a>", { compact: 1 } as unknown as {
        compact: boolean;
      }),
    ).toThrow('The "compact" property must be of type boolean, got number');
    expect(
      Bun.XML.parse("<a>1</a>", { compact: false, extra: true } as {
        compact: false;
      }),
    ).toEqual({ name: "a", attributes: {}, children: ["1"] });
  });

  test("an R2 body window parses without slicing or decoding to a string", () => {
    const { all, view } = r2BodyWindow();
    const expected = {
      name: "a",
      attributes: { x: "1" },
      children: ["t", { name: "b", attributes: {}, children: [] }, "u"],
    };
    expect(Bun.XML.parse(view, { compact: false })).toEqual(expected);
    expect(
      Bun.XML.parse(
        new DataView(all.buffer, view.byteOffset, view.byteLength),
        { compact: false },
      ),
    ).toEqual(expected);
    expect(Bun.XML.parse(view)).toEqual({
      a: { "@x": "1", "#text": "tu", b: "" },
    });
  });

  test.skipIf(!RECORDED_WINDOW)(
    `matches the recorded ${FULL_BUN_VERSION} snapshot`,
    () => {
      expect(currentSnapshot()).toEqual(RECORDED_WINDOW as BunXmlSnapshot);
    },
  );

  test("the repo pin has a recorded snapshot entry", () => {
    const pin = readFileSync(
      join(import.meta.dir, "..", ".bun-version"),
      "utf8",
    ).trim();
    const keys = Object.keys(WINDOW_SNAPSHOT.versions);
    expect(keys.some((key) => key === pin || key.startsWith(`${pin}+`))).toBe(
      true,
    );
  });

  test("every recorded entry has the full probe shape", () => {
    const expected = Object.keys(currentSnapshot()).sort();
    for (const entry of Object.values(WINDOW_SNAPSHOT.versions)) {
      expect(Object.keys(entry ?? {}).sort()).toEqual(expected);
    }
  });

  test("snapshot keys are CLI identities, not package_json_version", () => {
    const keys = Object.keys(WINDOW_SNAPSHOT.versions);
    for (const key of keys) {
      expect(key).toMatch(/^\d+\.\d+\.\d+(?:-[a-z]+\.\d+)?\+[0-9a-f]{9,}$/);
      expect(key).not.toBe(Bun.version);
    }
    expect(keys).toContain("1.4.6-canary.1+fc61a737b");
  });

  test("comments/PIs outside the root are not represented", () => {
    expect(Bun.XML.parse("<!--x--><a>1</a><?pi data?>")).toEqual({ a: "1" });
    expect(() => Bun.XML.parse("<a/><b/>")).toThrow(/Only one root/);
  });

  test("stringify round-trips both shapes", () => {
    const compact = Bun.XML.parse(
      `<order id="A1"><item sku="x">Tea</item><paid/></order>`,
    );
    expect(Bun.XML.parse(serialize(compact))).toEqual(compact);

    const node = Bun.XML.parse(`<p class="x">Hi <b>!</b><!-- bye --></p>`, {
      compact: false,
    });
    expect(Bun.XML.parse(serialize(node), { compact: false })).toEqual(node);

    // Neither shape represents the XML declaration or the DTD; stringify emits the element only.
    const declared = Bun.XML.parse(
      `<?xml version="1.0" encoding="UTF-8"?><a>1</a>`,
    );
    expect(serialize(declared)).toBe("<a>1</a>");
  });

  test("stringify matches the documented compact and node examples", () => {
    expect(
      Bun.XML.stringify({
        order: { "@id": "A1", item: ["Tea", "Mug"], paid: null },
      }),
    ).toBe('<order id="A1"><item>Tea</item><item>Mug</item><paid/></order>');
    expect(
      Bun.XML.stringify(
        {
          name: "p",
          attributes: { class: "x" },
          children: ["Hi ", { name: "b", children: ["!"] }],
        },
        null,
        2,
      ),
    ).toBe('<p class="x">Hi <b>!</b></p>');
    const withComment = Bun.XML.stringify({
      name: "p",
      attributes: { class: "lead" },
      children: [
        "Hello ",
        { name: "b", children: ["world"] },
        { comment: " draft " },
      ],
    });
    expect(withComment).toBe(
      '<p class="lead">Hello <b>world</b><!-- draft --></p>',
    );
    expect(
      Bun.XML.stringify({
        name: "p",
        attributes: { class: "lead" },
        children: [
          "Hello ",
          { name: "b", children: ["world"] },
          "!",
          { comment: " draft " },
        ],
      }),
    ).toBe('<p class="lead">Hello <b>world</b>!<!-- draft --></p>');
    expect(
      Bun.XML.stringify({
        order: {
          "@id": "A1",
          customer: "Ada",
          item: [{ "@sku": "tea", "#text": "Green tea" }, { "@sku": "mug" }],
          paid: null,
        },
      }),
    ).toBe(
      '<order id="A1"><customer>Ada</customer><item sku="tea">Green tea</item><item sku="mug"/><paid/></order>',
    );
    const parsed = Bun.XML.parse(`
      <order id="A1" currency="USD">
        <customer>Ada</customer>
        <item sku="tea" qty="2">Green tea</item>
        <item sku="mug" qty="1">Mug</item>
        <paid/>
      </order>
    `);
    expect(Bun.XML.stringify(parsed, null, 2)).toBe(
      [
        '<order id="A1" currency="USD">',
        "  <customer>Ada</customer>",
        '  <item sku="tea" qty="2">Green tea</item>',
        '  <item sku="mug" qty="1">Mug</item>',
        "  <paid/>",
        "</order>",
      ].join("\n"),
    );
    expect(Bun.XML.parse(withComment)).toEqual({
      p: { "@class": "lead", "#text": "Hello ", b: "world" },
    });
    expect(Bun.XML.parse(withComment, { compact: false })).toEqual({
      name: "p",
      attributes: { class: "lead" },
      children: [
        "Hello ",
        { name: "b", attributes: {}, children: ["world"] },
        { comment: " draft " },
      ],
    });

    // `paid: null` becomes an empty element. Parsing that element back yields "".
    expect(
      Bun.XML.parse(
        '<order id="A1"><item>Tea</item><item>Mug</item><paid/></order>',
      ),
    ).toEqual({
      order: { "@id": "A1", item: ["Tea", "Mug"], paid: "" },
    });
    expect(() =>
      Reflect.apply(Bun.XML.stringify, Bun.XML, [{ a: 1 }, 2]),
    ).toThrow("XML.stringify does not support the replacer argument");
  });

  test("stringify escapes text and rejects invalid names", () => {
    expect(
      Bun.XML.stringify({
        order: { "@id": "A&1", item: ["<Tea>"], paid: null },
      }),
    ).toBe('<order id="A&amp;1"><item>&lt;Tea&gt;</item><paid/></order>');
    expect(Bun.XML.stringify({ a: { "@x": null, "@y": "1" } })).toBe(
      '<a y="1"/>',
    );
    expect(() => Bun.XML.stringify({ "bad name": "x" })).toThrow(
      /not a valid XML element name/,
    );
  });

  test("stringify renders scalars, comments, PIs and indentation", () => {
    expect(
      Bun.XML.stringify({
        name: "n",
        children: [1, true, 2n, new Date("2020-01-01T00:00:00.000Z")],
      }),
    ).toBe("<n>1true22020-01-01T00:00:00.000Z</n>");

    // Element-only content is indented; a text child keeps the element on one line.
    expect(
      Bun.XML.stringify(
        { name: "a", children: [{ name: "b", children: ["x"] }] },
        null,
        2,
      ),
    ).toBe("<a>\n  <b>x</b>\n</a>");
    expect(
      Bun.XML.stringify(
        { name: "a", children: ["t", { name: "b", children: ["x"] }] },
        null,
        2,
      ),
    ).toBe("<a>t<b>x</b></a>");

    expect(
      Bun.XML.stringify({
        name: "a",
        children: [{ comment: "x" }, { target: "go", data: "now" }],
      }),
    ).toBe("<a><!--x--><?go now?></a>");
  });

  test("stringify rejects values XML cannot represent", () => {
    expect(() => Bun.XML.stringify({ a: "\u0000" })).toThrow(/U\+0000/);
    expect(() =>
      Bun.XML.stringify({ name: "a", children: [{ comment: "x--y" }] }),
    ).toThrow(/comment/);
    expect(() =>
      Bun.XML.stringify({
        name: "a",
        children: [{ target: "go", data: "x?>y" }],
      }),
    ).toThrow(/processing instruction/);

    type CircularNode = { name: string; children: CircularNode[] };
    const circular: CircularNode = { name: "a", children: [] };
    circular.children.push(circular);
    expect(() => Bun.XML.stringify(circular)).toThrow(/circular/i);

    expect(Bun.XML.stringify(undefined)).toBeUndefined();
    expect(Bun.XML.stringify(() => 1)).toBeUndefined();
    expect(
      Bun.XML.stringify({
        order: { keep: "y", skip: Symbol("s"), fn: () => 1, u: undefined },
      }),
    ).toBe("<order><keep>y</keep></order>");
    expect(() => Bun.XML.stringify({ a: 1, b: 2 })).toThrow(
      "XML.stringify: an XML document has exactly one root element, but the top-level object has more than one key",
    );
    // A `name` makes the object a tree node, so a sibling key is not an element.
    expect(
      Bun.XML.stringify({
        name: "p",
        attributes: { class: "lead" },
        extra: "nope",
        children: ["Hi"],
      }),
    ).toBe('<p class="lead">Hi</p>');
    // `comment` is a comment only inside `children`. At the root it is an element name.
    expect(Bun.XML.stringify({ comment: " draft " })).toBe(
      "<comment> draft </comment>",
    );
  });

  test("a node's children must be an array even though the docs type allows one child", () => {
    // The documented NodeInput.children union includes a single NodeInput / Comment /
    // ProcessingInstruction, but both 1.4.5 and 1.4.6-canary require an array.
    expect(() =>
      Bun.XML.stringify({ name: "a", children: { name: "b" } } as never),
    ).toThrow("XML.stringify: a node's children must be an array");
    expect(Bun.XML.stringify({ name: "a", children: [{ name: "b" }] })).toBe(
      "<a><b/></a>",
    );
  });

  test("a node with neither attributes nor children serializes as a compact document", () => {
    // The object has a string `name`, but no attributes/children property, so stringify
    // reads it as a compact Document rather than a tree Node.
    expect(Bun.XML.stringify({ name: "a" } as never)).toBe("<name>a</name>");
    expect(Bun.XML.stringify({ name: "a", attributes: null } as never)).toBe(
      "<a/>",
    );
    expect(Bun.XML.stringify({ name: "a", children: null } as never)).toBe(
      "<a/>",
    );
  });

  test("stringify skips inherited keys and escapes CR/attribute whitespace", () => {
    const inherited = Object.assign(
      Object.create({ inherited: "x" }) as object,
      {
        name: "a",
        children: ["t"],
      },
    );
    expect(Bun.XML.stringify(inherited)).toBe("<a>t</a>");
    expect(Bun.XML.stringify({ a: "a\rb" })).toBe("<a>a&#xD;b</a>");
    expect(Bun.XML.stringify({ a: { "@x": "1\t2\n3\r4" } })).toBe(
      '<a x="1&#x9;2&#xA;3&#xD;4"/>',
    );
  });

  test("stringify rejects root arrays, nested arrays and surrogates", () => {
    expect(() => Bun.XML.stringify([1, 2] as never)).toThrow(
      /expects an object/,
    );
    expect(() =>
      Bun.XML.stringify({ name: "a", children: [[1]] } as never),
    ).toThrow(/cannot contain arrays/);
    expect(() => Bun.XML.stringify({ a: "\uD800" })).toThrow(/U\+D800/);
    expect(() => Bun.XML.stringify({ a: "\uFFFE" })).toThrow(/U\+FFFE/);
    expect(() =>
      Bun.XML.stringify({ name: "a", children: [{ comment: "x-" }] }),
    ).toThrow(/comment/);
    expect(() =>
      Bun.XML.stringify({
        name: "a",
        children: [{ target: "1bad", data: "" }],
      }),
    ).toThrow(/processing instruction/);
  });

  test("whitespace and empty elements stay literal strings", () => {
    expect(Bun.XML.parse("<a><paid/></a>")).toEqual(
      Bun.XML.parse("<a><paid></paid></a>"),
    );
    expect(Bun.XML.parse("<name>\n  value\n</name>")).toEqual({
      name: "\n  value\n",
    });
    expect(Bun.XML.parse("<a>  </a>")).toEqual({ a: "  " });
    expect(Bun.XML.parse("<a>\n</a>")).toEqual({ a: "\n" });
    expect(Bun.XML.parse("<r>\n  <a/>\n  <b/>\n</r>")).toEqual({
      r: { a: "", b: "" },
    });
    expect(Bun.XML.parse("<p>Hello <b>world</b> \n!</p>")).toEqual({
      p: { "#text": "Hello  \n!", b: "world" },
    });
    expect(Bun.XML.parse("<r><n>2</n><b>true</b></r>")).toEqual({
      r: { n: "2", b: "true" },
    });
    expect(Bun.XML.parse("<a>a\r\nb</a>")).toEqual({ a: "a\nb" });
    expect(Bun.XML.parse("<r><item>a</item></r>")).toEqual({
      r: { item: "a" },
    });
    expect(Bun.XML.parse("<r><item>a</item><item>b</item></r>")).toEqual({
      r: { item: ["a", "b"] },
    });
    expect(Bun.XML.parse("<a/>", { compact: false })).toEqual({
      name: "a",
      attributes: {},
      children: [],
    });
  });

  test("an undeclared entity is kept only when an unread DTD might declare it", () => {
    expect(() => Bun.XML.parse("<a>&foo;</a>")).toThrow(
      "XML Parse error: Entity 'foo' is not declared",
    );
    expect(() => Bun.XML.parse("<a>&nbsp;</a>")).toThrow(
      "XML Parse error: Entity 'nbsp' is not declared",
    );
    expect(
      Bun.XML.parse(
        '<!DOCTYPE a SYSTEM "http://127.0.0.1:9/x.dtd"><a>&nbsp;</a>',
      ),
    ).toEqual({ a: "&nbsp;" });
    expect(
      Bun.XML.parse(
        '<?xml version="1.0" standalone="no"?><!DOCTYPE a PUBLIC "-//x//y" "http://127.0.0.1:9/x.dtd"><a>&nbsp;</a>',
      ),
    ).toEqual({ a: "&nbsp;" });
    expect(() =>
      Bun.XML.parse(
        '<?xml version="1.0" standalone="yes"?><!DOCTYPE a SYSTEM "http://127.0.0.1:9/x.dtd"><a>&nbsp;</a>',
      ),
    ).toThrow("XML Parse error: Entity 'nbsp' is not declared");
    expect(
      Bun.XML.parse(
        '<!DOCTYPE a [<!ENTITY % pe SYSTEM "http://127.0.0.1:9/e.dtd"> %pe;]><a>&nbsp;</a>',
      ),
    ).toEqual({ a: "&nbsp;" });
    expect(() =>
      Bun.XML.parse(
        '<!DOCTYPE a [<!ENTITY % pe "bar"><!ENTITY x "%pe;">]><a>&x;</a>',
      ),
    ).toThrow(
      "XML Parse error: Parameter entity references are not allowed inside markup declarations in the internal subset",
    );
  });

  test("a broken internal subset, an external entity, and the expansion limit are SyntaxErrors", () => {
    expect(() => Bun.XML.parse("<!DOCTYPE a [<!ELEMENT a EMPTY><a/>")).toThrow(
      SyntaxError,
    );
    expect(() => Bun.XML.parse("<!DOCTYPE a [<!ELEMENT a EMPTY><a/>")).toThrow(
      "XML Parse error: Expected a markup declaration or ']' in the internal subset but found '<a'",
    );
    expect(() => Bun.XML.parse("<!DOCTYPE a [<!ELEMENT a (b>]><a/>")).toThrow(
      SyntaxError,
    );
    expect(
      Bun.XML.parse(
        '<!DOCTYPE a [<!ENTITY e SYSTEM "file:///etc/passwd">]><a>&e;</a>',
      ),
    ).toEqual({ a: "&e;" });
    expect(
      Bun.XML.parse('<!DOCTYPE a [<!ATTLIST a x CDATA "d">]><a/>'),
    ).toEqual({ a: { "@x": "d" } });
    expect(Bun.XML.parse('<a xmlns:p="urn:x"><p:b p:c="1"/></a>')).toEqual({
      a: { "@xmlns:p": "urn:x", "p:b": { "@p:c": "1" } },
    });

    const entities = ['<!ENTITY e0 "x">'];
    for (let level = 1; level <= 6; level++) {
      entities.push(`<!ENTITY e${level} "${`&e${level - 1};`.repeat(10)}">`);
    }
    expect(() =>
      Bun.XML.parse(`<!DOCTYPE r [${entities.join("")}]><r>&e6;</r>`),
    ).toThrow(SyntaxError);
    expect(() =>
      Bun.XML.parse(`<!DOCTYPE r [${entities.join("")}]><r>&e6;</r>`),
    ).toThrow(
      "XML Parse error: Entity expansion exceeds the amplification limit",
    );
  });

  test("the parser stays on XML 1.0 rules and does not validate the DTD", () => {
    expect(Bun.XML.parse('<?xml version="1.1"?><a/>')).toEqual({ a: "" });
    expect(() => Bun.XML.parse('<?xml version="1.1"?><a>&#1;</a>')).toThrow(
      "XML Parse error: Character reference '&#1;' is not a valid XML character",
    );
    expect(() => Bun.XML.parse('<?xml version="2.0"?><a/>')).toThrow(
      "XML Parse error: Unsupported XML version '2.0' (this is an XML 1.0 parser)",
    );
    expect(() =>
      Bun.XML.parse('<?xml version="1.0" encoding="??"?><a/>'),
    ).toThrow(
      "XML Parse error: Invalid encoding name '??' in the XML declaration",
    );
    expect(
      Bun.XML.parse('<?xml version="1.0" encoding="ISO-8859-1"?><a>é</a>'),
    ).toEqual({ a: "é" });
    expect(
      Bun.XML.parse('<!DOCTYPE a [<!ATTLIST a x CDATA #FIXED "d">]><a x="z"/>'),
    ).toEqual({ a: { "@x": "z" } });
    expect(
      Bun.XML.parse('<!DOCTYPE a [<!ATTLIST a x (a|b) "a">]><a x="z"/>'),
    ).toEqual({ a: { "@x": "z" } });
    expect(
      Bun.XML.parse("<!DOCTYPE a [<!ATTLIST a x CDATA #IMPLIED>]><a/>"),
    ).toEqual({ a: "" });
    expect(Bun.XML.parse('<a x="&#10;"/>')).toEqual({ a: { "@x": "\n" } });
    expect(Bun.XML.parse('<a x="  a   b  "/>')).toEqual({
      a: { "@x": "  a   b  " },
    });
    expect(() => Bun.XML.parse('<a x="1" x="2"/>')).toThrow(
      "XML Parse error: Duplicate attribute 'x'",
    );
    expect(() => Bun.XML.parse("<a/> trailing")).toThrow(
      "XML Parse error: Unexpected 'trailing' after the root element",
    );
    expect(() => Bun.XML.parse("<a><b></a>")).toThrow(
      "XML Parse error: Expected closing tag </b> but found </a>",
    );
  });

  test("stringify caps indentation at ten characters", () => {
    const node = { name: "a", children: [{ name: "b" }] };
    expect(Bun.XML.stringify(node, null, 20)).toBe("<a>\n          <b/>\n</a>");
    expect(Bun.XML.stringify(node, null, "abcdefghijkl")).toBe(
      "<a>\nabcdefghij<b/>\n</a>",
    );
  });
});
