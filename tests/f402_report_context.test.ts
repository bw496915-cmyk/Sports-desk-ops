import { describe, expect, test } from "bun:test";
import {
  buildDnsPrefetchExpression,
  buildReportCustomerContextExpression,
  reportCustomerContextUrl,
  warmPortalOrigin,
} from "../lib/f402_report_context.ts";

describe("f402 report customer context", () => {
  test("builds manager.html URL with CustomerID and AgentView=ON", () => {
    const url = reportCustomerContextUrl("https://fantasy402.com", "CUST1");
    expect(url.startsWith("https://fantasy402.com/manager.html?")).toBe(true);
    expect(url).toContain("CustomerID=CUST1");
    expect(url).toContain("AgentView=ON");
  });

  test("in-page expression sets sessionStorage customerID", () => {
    const expr = buildReportCustomerContextExpression("CUST1");
    expect(expr).toContain('sessionStorage.setItem("customerID"');
    expect(expr).toContain("CUST1");
  });
});

describe("portal warm-up expression", () => {
  test("injects dns-prefetch and preconnect for the canonical origin, once", () => {
    const expr = buildDnsPrefetchExpression(
      "https://fantasy402.com/manager.html?v=1",
    );
    const links: Array<{ rel: string; href: string }> = [];
    const head = {
      appendChild(node: { rel: string; href: string }) {
        links.push(node);
      },
    };
    const document = {
      head,
      createElement: () => ({ rel: "", href: "" }),
      querySelector: (selector: string) => {
        const rel = /rel="([^"]+)"/.exec(selector)?.[1] ?? "";
        const href = /href="([^"]+)"/.exec(selector)?.[1] ?? "";
        return (
          links.find((link) => link.rel === rel && link.href === href) ?? null
        );
      },
    };

    const run = new Function("document", `return ${expr};`) as (
      doc: unknown,
    ) => {
      origin: string;
      injected: string[];
    };

    const first = run(document);
    expect(first.origin).toBe("https://fantasy402.com");
    expect(first.injected).toEqual(["dns-prefetch", "preconnect"]);
    expect(links.map((link) => link.rel)).toEqual([
      "dns-prefetch",
      "preconnect",
    ]);

    // Idempotent: a second warm-up on the same page adds nothing.
    const second = run(document);
    expect(second.injected).toEqual([]);
    expect(links).toHaveLength(2);
  });
});

describe("warmPortalOrigin", () => {
  test("reports what was injected and never throws", async () => {
    const installed = await warmPortalOrigin(
      {
        evaluate: async () => ({
          origin: "https://fantasy402.com",
          injected: ["dns-prefetch", "preconnect"],
        }),
      },
      "https://fantasy402.com/manager.html",
    );
    expect(installed).toEqual({
      origin: "https://fantasy402.com",
      injected: ["dns-prefetch", "preconnect"],
      error: null,
    });

    const alreadyWarm = await warmPortalOrigin(
      {
        evaluate: async () => ({
          origin: "https://fantasy402.com",
          injected: [],
        }),
      },
      "https://fantasy402.com",
    );
    expect(alreadyWarm.injected).toEqual([]);
    expect(alreadyWarm.error).toBeNull();

    const thrown = await warmPortalOrigin(
      {
        evaluate: async () => {
          throw new Error("no CDP session");
        },
      },
      "https://fantasy402.com",
    );
    expect(thrown.error).toBe("no CDP session");
    expect(thrown.injected).toEqual([]);

    const garbage = await warmPortalOrigin(
      { evaluate: async () => "true" },
      "https://fantasy402.com",
    );
    expect(garbage.error).toMatch(/non-object/);
  });
});
