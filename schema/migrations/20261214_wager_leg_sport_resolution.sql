-- Adds resolved-sport columns to sportsdesk_wager_legs.
-- The existing sport TEXT column is retained as audit-only (known wrong: NFL leg says BASKETBALL).
-- NULL sport_id is the single unresolved signal. Apply via scripts/backfill_wager_leg_sports.ts
-- or the runtime ensureWagerLegSportSchema() helper (SQLite lacks ADD COLUMN IF NOT EXISTS).

ALTER TABLE sportsdesk_wager_legs ADD COLUMN sport_id INTEGER NULL;
ALTER TABLE sportsdesk_wager_legs ADD COLUMN sport_source TEXT NOT NULL DEFAULT 'unresolved';
ALTER TABLE sportsdesk_wager_legs ADD COLUMN sport_resolution_reason TEXT NULL;
ALTER TABLE sportsdesk_wager_legs ADD COLUMN sport_resolved_at TIMESTAMPTZ NULL;
