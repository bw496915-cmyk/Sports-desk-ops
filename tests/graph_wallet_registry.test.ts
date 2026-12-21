import { describe, expect, test } from "bun:test";
import {
  GRAPH_WALLET_ADDRESS_RE,
  loadGraphWalletRegistry,
} from "../lib/graph_wallet_registry.ts";

describe("graph wallet registry config", () => {
  test("loads all 39 configured wallets and quarantines invalid addresses without dropping them", () => {
    const r = loadGraphWalletRegistry();
    expect(r.configuredCount).toBe(39);
    expect(r.validCount).toBe(23);
    expect(r.quarantinedCount).toBe(16);
    const bad = r.wallets.filter((w) => w.quarantined);
    expect(bad).toHaveLength(16);
    for (const w of bad) {
      expect(w.walletAddressValid).toBe(false);
      expect(GRAPH_WALLET_ADDRESS_RE.test(w.address)).toBe(false);
      expect(w.quarantineReason).toContain("invalid_wallet_address");
    }
    expect(r.wallets.filter((w) => w.walletAddressValid)).toHaveLength(23);
  });
});
