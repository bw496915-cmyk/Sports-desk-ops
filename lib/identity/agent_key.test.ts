import { describe, expect, test } from "bun:test";
import {
  DEFAULT_MASTER_ROOT_KEYS,
  LeafAgentKeyError,
  agentKeyOf,
  leafAgentKeyOf,
  rawAgentIdOf,
  tryAgentKeyOf,
  wagerAgentKeyOf,
} from "./agent_key.ts";

describe("agentKeyOf", () => {
  test("precedence is AgentLogin > Login > AgentID > agentID, trimmed + upper-cased", () => {
    expect(
      String(
        agentKeyOf({ AgentLogin: "texas50 ", Login: "CUST1", AgentID: "A9" }),
      ),
    ).toBe("TEXAS50");
    expect(String(agentKeyOf({ Login: "cust1 ", AgentID: "A9" }))).toBe(
      "CUST1",
    );
    expect(String(agentKeyOf({ AgentID: "hrgroup   " }))).toBe("HRGROUP");
    expect(String(agentKeyOf({ agentID: "legacy1" }))).toBe("LEGACY1");
  });

  test("requires at least one non-blank identity field", () => {
    expect(() => agentKeyOf({} as unknown as { AgentID: string })).toThrow(
      TypeError,
    );
    expect(() => agentKeyOf({ AgentID: "  " })).toThrow(TypeError);
    expect(tryAgentKeyOf({})).toBeNull();
    expect(tryAgentKeyOf({ AgentLogin: " ", Login: null })).toBeNull();
    expect(String(tryAgentKeyOf({ Login: " ok1 " })!)).toBe("OK1");
  });

  test("AgentKey is not a padded customer id (no trailing-space padding)", () => {
    const key = String(agentKeyOf({ AgentID: "BRT5603_0 " }));
    expect(key).toBe("BRT5603_0");
    expect(key.length).toBe(9);
    expect(key.endsWith(" ")).toBe(false);
  });
});

describe("leafAgentKeyOf", () => {
  test("rejects the default master root BILLY666", () => {
    const billy = agentKeyOf({ AgentID: "billy666" });
    expect(DEFAULT_MASTER_ROOT_KEYS.has(billy)).toBe(true);
    expect(() => leafAgentKeyOf(billy)).toThrow(LeafAgentKeyError);
  });

  test("rejects caller-supplied hierarchy roots and brands leaf keys", () => {
    const root = agentKeyOf({ AgentLogin: "NOLAWOLF" });
    expect(() =>
      leafAgentKeyOf(root, new Set([...DEFAULT_MASTER_ROOT_KEYS, root])),
    ).toThrow(LeafAgentKeyError);
    const leaf = leafAgentKeyOf(agentKeyOf({ AgentLogin: "TEXAS50" }));
    expect(String(leaf)).toBe("TEXAS50");
  });
});

describe("wagerAgentKeyOf", () => {
  test("precedence AgentLogin > AgentID > agentID; Login (customer) never used", () => {
    expect(
      String(
        wagerAgentKeyOf({
          AgentID: "AGENTID_X",
          AgentLogin: "agentlogin_y ",
          Login: "CUST1",
        }),
      ),
    ).toBe("AGENTLOGIN_Y");
    expect(
      String(wagerAgentKeyOf({ AgentID: "agentid_x", Login: "CUST1" })),
    ).toBe("AGENTID_X");
    expect(String(wagerAgentKeyOf({ agentId: "legacy9" }))).toBe("LEGACY9");
    expect(wagerAgentKeyOf({ Login: "CUST1" })).toBeNull();
    expect(wagerAgentKeyOf({})).toBeNull();
    expect(String(wagerAgentKeyOf({ AgentID: 42, AgentLogin: null })!)).toBe(
      "42",
    );
    expect(String(wagerAgentKeyOf({ AgentID: 42, AgentLogin: 7 })!)).toBe("7");
    expect(wagerAgentKeyOf({ AgentID: Number.NaN })).toBeNull();
  });
});

describe("rawAgentIdOf", () => {
  test("trims without normalizing case; blank becomes null", () => {
    expect(String(rawAgentIdOf("  Texas50 ")!)).toBe("Texas50");
    expect(rawAgentIdOf("   ")).toBeNull();
    expect(rawAgentIdOf(undefined)).toBeNull();
    expect(rawAgentIdOf(null)).toBeNull();
  });
});
