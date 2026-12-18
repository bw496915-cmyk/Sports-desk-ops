export interface SlaDisplayTokenEntry {
  readonly state_id?: string;
  readonly token_name?: string;
  readonly fg_hex?: string;
  readonly bg_hex?: string;
  readonly border_hex?: string;
  readonly border_style?: string;
  readonly glyph?: string;
  readonly description?: string;
}

export declare const meta: {
  readonly schema: string;
  readonly toml_spec?: string;
  readonly version: string;
  readonly author: string;
  readonly updated_at: string;
};

export declare const gates: Readonly<Record<string, number>>;
export declare const layout: Readonly<Record<string, number>>;
export declare const motion: Readonly<Record<string, number>>;

export declare const surfaces: Readonly<
  Record<string, { readonly token_name?: string; readonly hex?: string }>
>;

export declare const ui: Readonly<
  Record<
    string,
    {
      readonly token_name?: string;
      readonly hex?: string;
      readonly role?: string;
    }
  >
>;

export declare const ingestion: Readonly<
  Record<
    string,
    {
      readonly channel_id?: number;
      readonly token_name?: string;
      readonly hex?: string;
      readonly channel_status?: string;
    }
  >
>;

export declare const routes: Readonly<
  Record<string, { readonly token_name?: string; readonly hex?: string }>
>;

export declare const sla: {
  readonly fresh?: SlaDisplayTokenEntry;
  readonly warn?: SlaDisplayTokenEntry;
  readonly stale?: SlaDisplayTokenEntry;
  readonly poison?: SlaDisplayTokenEntry;
  readonly thresholds?: {
    readonly warn_elapsed_ms: number;
    readonly stale_elapsed_ms: number;
    readonly r2_publish_warn_ms: number;
    readonly r2_publish_stale_ms: number;
    readonly r2_window_lag_warn_ms: number;
    readonly r2_window_lag_stale_ms: number;
    readonly dns_error_delta_warn: number;
    readonly dns_error_delta_stale: number;
    readonly dns_inflight_warn: number;
    readonly dns_inflight_stale: number;
  };
};

export declare const bitmasks: {
  readonly bet_legs?: Readonly<Record<string, number>> & {
    readonly IS_LIVE_LEG: number;
    readonly IS_ALT_SPREAD_PLUS_5000: number;
    readonly IS_SPLIT_MARKET_EXEMPT: number;
    readonly IS_SIGNAL_DONOR_EXEMPT: number;
    readonly IS_PARTNER_118_SKIN: number;
    readonly IS_SAME_GAME_CORRELATED: number;
    readonly IS_CROSS_REF_ATTRIBUTED: number;
  };
  readonly ui_state?: Readonly<Record<string, number>> & {
    readonly MODAL_OPEN_BIT: number;
    readonly INSPECTOR_DRAWER_BIT: number;
    readonly FILTER_LOCK_BIT: number;
    readonly ARIA_LIVE_COALESCE_BIT: number;
    readonly FOCUS_RING_VISIBLE_BIT: number;
    readonly CAS_CONFLICT_RETRY_BIT: number;
    readonly STALE_SNAPSHOT_POISON_BIT: number;
  };
};

export declare const cli: Readonly<
  Record<string, Readonly<Record<string, unknown>>>
>;
export declare const contracts: Readonly<
  Record<string, Readonly<Record<string, unknown>>>
>;
export declare const cas_states: Readonly<
  Record<string, Readonly<Record<string, unknown>>>
>;
export declare const bridges: Readonly<
  Record<string, Readonly<Record<string, unknown>>>
>;
export declare const aliases: Readonly<Record<string, string>>;
export declare const keymap: Readonly<
  Record<string, Readonly<Record<string, unknown>>>
>;
export declare const tokens: Readonly<Record<string, string>>;

export declare const wire: {
  readonly magic: number;
  readonly schema_version: number;
  readonly supported_versions: readonly number[];
};

export declare const limits: {
  readonly wager_velocity_capacity: number;
  readonly queue_capacity: number;
  readonly cas_max_retries: number;
  readonly poll_circuit_breaker_max: number;
};

export declare const bitsets: {
  readonly source_bridge_words: number;
  readonly live_delay_min_sec: number;
  readonly live_delay_max_sec: number;
};

export declare const colors: {
  readonly bg_base: string;
  readonly accent_live: string;
  readonly alert_critical: string;
};

export interface DesignTokensToml {
  readonly meta: typeof meta;
  readonly gates: typeof gates;
  readonly layout: typeof layout;
  readonly motion: typeof motion;
  readonly surfaces: typeof surfaces;
  readonly cli: typeof cli;
  readonly contracts: typeof contracts;
  readonly ui: typeof ui;
  readonly sla: typeof sla;
  readonly cas_states: typeof cas_states;
  readonly bridges: typeof bridges;
  readonly ingestion: typeof ingestion;
  readonly routes: typeof routes;
  readonly aliases: typeof aliases;
  readonly bitmasks: typeof bitmasks;
  readonly keymap: typeof keymap;
  readonly tokens: typeof tokens;
  readonly wire: typeof wire;
  readonly limits: typeof limits;
  readonly bitsets: typeof bitsets;
  readonly colors: typeof colors;
}

declare const designTokensToml: DesignTokensToml;

export default designTokensToml;
