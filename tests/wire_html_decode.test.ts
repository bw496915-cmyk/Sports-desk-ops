import { describe, expect, test } from "bun:test";
import { decodeWireEntities2Pass } from "../src/lib/wire_html_decode.ts";

describe("decodeWireEntities2Pass", () => {
  test("decodes double-encoded Fenerbahce before delimiter splitting", () => {
    const raw =
      "M.G16892954 Top Soccer - Linzer Athletik Sport Klub Linz vs Fenerbah&#038;ccedil;e / Match / Fenerbah&#038;ccedil;e total throw-ins / Under 22.5 -139&#x0D;\n";
    const decoded = decodeWireEntities2Pass(raw);
    expect(decoded).toContain("Fenerbahçe");
    expect(decoded).not.toContain("#038");
    expect(decoded).not.toContain("&ccedil;");
  });

  test("decodes numeric hex, fractional lines, and rejects surrogate/control code points", () => {
    expect(
      decodeWireEntities2Pass("Giants +9&frac12; &amp; &#x27;ML&#x27;"),
    ).toBe("Giants +9½ & 'ML'");
    expect(decodeWireEntities2Pass("&#0;&#xD800;&#x110000;")).toBe(
      "&#0;&#xD800;&#x110000;",
    );
  });

  test("bounds decoding strictly to 2 passes", () => {
    expect(decodeWireEntities2Pass("&amp;amp;amp;")).toBe("&amp;");
  });
});
