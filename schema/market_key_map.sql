-- Declarative market_key_map + immutable wire_facts schema (SQLite / Cloudflare D1)
-- Separates immutable wire facts (wager_legs) from pure 1:1 data mappings (market_key_map).

CREATE TABLE IF NOT EXISTS wager_legs (
  source_id        INTEGER NOT NULL CHECK (source_id IN (1, 2)),
  native_ticket_id TEXT    NOT NULL,
  leg_idx          INTEGER NOT NULL CHECK (leg_idx >= 0),
  placed_at_ms     INTEGER NOT NULL,
  stake_cents      INTEGER NOT NULL,
  event_id         TEXT    NOT NULL,
  sport_id         INTEGER NOT NULL CHECK (sport_id >= 0),
  participant_side INTEGER NOT NULL CHECK (participant_side IN (0, 1, 2)),
  raw_market_key   TEXT    NOT NULL,
  wire_market_id   INTEGER CHECK (wire_market_id IS NULL OR wire_market_id > 0),
  PRIMARY KEY (source_id, native_ticket_id, leg_idx)
);

CREATE INDEX IF NOT EXISTS idx_wager_legs_window
  ON wager_legs (placed_at_ms, source_id);

CREATE TABLE IF NOT EXISTS market_key_map (
  source_id        INTEGER NOT NULL CHECK (source_id IN (1, 2)),
  sport_id         INTEGER NOT NULL CHECK (sport_id >= 0),
  participant_side INTEGER NOT NULL CHECK (participant_side IN (0, 1, 2)),
  raw_market_key   TEXT    NOT NULL CHECK (length(raw_market_key) > 0),
  ppm_market_id    INTEGER NOT NULL CHECK (ppm_market_id > 0),
  PRIMARY KEY (source_id, sport_id, participant_side, raw_market_key)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_market_key_map_ppm_id
  ON market_key_map (ppm_market_id);

CREATE VIEW IF NOT EXISTS v_resolved_legs AS
SELECT
  l.source_id,
  l.native_ticket_id,
  l.leg_idx,
  l.placed_at_ms,
  l.stake_cents,
  l.sport_id,
  l.participant_side,
  COALESCE(l.wire_market_id, m.ppm_market_id) AS ppm_market_id,
  l.raw_market_key
FROM wager_legs AS l
LEFT JOIN market_key_map AS m
  ON m.source_id        = l.source_id
 AND m.sport_id         = l.sport_id
 AND m.participant_side = l.participant_side
 AND m.raw_market_key   = l.raw_market_key;
