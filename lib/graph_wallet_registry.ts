/** Validated wallet registry loaded from config/graph_wallets.json (no hardcoded wallet arrays). */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export const GRAPH_WALLET_ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;

export interface GraphWalletConfigEntry {
  readonly rank: number;
  readonly address: string;
  readonly f402CustomerId: string;
  readonly agentOwner: string;
  readonly archetype: string;
  readonly openBetsSummary: string;
  readonly openVolumeUsd: number;
  readonly openLegsCount: number;
  readonly enforcementStatus: string;
}

export interface ValidatedGraphWallet extends GraphWalletConfigEntry {
  readonly walletAddressValid: boolean;
  readonly quarantined: boolean;
  readonly quarantineReason: string | null;
}

export interface LoadedGraphWalletRegistry {
  readonly wallets: readonly ValidatedGraphWallet[];
  readonly configuredCount: number;
  readonly validCount: number;
  readonly quarantinedCount: number;
}

export const DEFAULT_GRAPH_WALLET_REGISTRY_PATH = resolve(
  import.meta.dir,
  "..",
  "config",
  "graph_wallets.json",
);

/** Load and validate every literal. Invalid addresses stay in the list as explicit quarantine records. */
export function loadGraphWalletRegistry(
  filePath: string = process.env.GRAPH_WALLET_REGISTRY_PATH?.trim() ||
    DEFAULT_GRAPH_WALLET_REGISTRY_PATH,
): LoadedGraphWalletRegistry {
  const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !Array.isArray((parsed as { wallets?: unknown }).wallets)
  ) {
    throw new Error("ERR_GRAPH_WALLET_REGISTRY: wallets[] missing");
  }
  const entries = (parsed as { wallets: unknown[] }).wallets;
  const wallets: ValidatedGraphWallet[] = entries.map((raw, index) => {
    const e = raw as Partial<GraphWalletConfigEntry>;
    if (
      typeof e.address !== "string" ||
      typeof e.rank !== "number" ||
      typeof e.f402CustomerId !== "string"
    ) {
      throw new Error(
        `ERR_GRAPH_WALLET_REGISTRY: malformed entry at index ${index}`,
      );
    }
    const valid = GRAPH_WALLET_ADDRESS_RE.test(e.address);
    return {
      rank: e.rank,
      address: e.address,
      f402CustomerId: e.f402CustomerId,
      agentOwner: typeof e.agentOwner === "string" ? e.agentOwner : "",
      archetype: typeof e.archetype === "string" ? e.archetype : "",
      openBetsSummary:
        typeof e.openBetsSummary === "string" ? e.openBetsSummary : "",
      openVolumeUsd: typeof e.openVolumeUsd === "number" ? e.openVolumeUsd : 0,
      openLegsCount: typeof e.openLegsCount === "number" ? e.openLegsCount : 0,
      enforcementStatus:
        typeof e.enforcementStatus === "string" ? e.enforcementStatus : "",
      walletAddressValid: valid,
      quarantined: !valid,
      quarantineReason: valid
        ? null
        : "invalid_wallet_address: fails /^0x[a-fA-F0-9]{40}$/; await canonical replacement",
    };
  });
  const validCount = wallets.filter((w) => w.walletAddressValid).length;
  return {
    wallets,
    configuredCount: wallets.length,
    validCount,
    quarantinedCount: wallets.length - validCount,
  };
}
