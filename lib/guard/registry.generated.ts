// AUTO-GENERATED from config/guard.toml + config/guard.env.yaml by scripts/gen_guard_registry.ts - do not edit.
// Regenerate with `bun run guard:gen`; `bun run guard:gen:check` fails on drift.

export const SOURCE_DIGEST =
  "sha256:6465d4cb85687660d046ec8c9f56ad91456e3d0f3b8d0325e7f7c9c924acb817";

export const MIME = {
  "capture-health": "application/vnd.sportsdesk.capture-health+json",
  manifest: "application/vnd.sportsdesk.manifest+json",
  pointer: "application/vnd.sportsdesk.pointer+json",
  stream: "application/vnd.sportsdesk.stream+json",
  "stream.wagers": "application/vnd.sportsdesk.stream.wagers+json",
} as const;

export const SCHEMA = {
  "capture-health": "https://schemas.sportsdesk.com/capture-health/v1",
  manifest: "https://schemas.sportsdesk.com/manifest/v1",
  pointer: "https://schemas.sportsdesk.com/pointer/v1",
  stream: "https://schemas.sportsdesk.com/stream/v1",
  "stream.wagers": "https://schemas.sportsdesk.com/stream-wagers/v1",
} as const;

export const UTI = {
  "capture-health": "com.sportsdesk.capture-health",
  manifest: "com.sportsdesk.manifest",
  pointer: "com.sportsdesk.pointer",
  stream: "com.sportsdesk.stream",
  "stream.wagers": "com.sportsdesk.stream.wagers",
} as const;

export const STREAMS = [
  {
    name: "wagers",
    source: "f402",
    slaMin: 60,
    emptyOk: false,
    emptyState: "empty",
  },
  {
    name: "ticker",
    source: "f402-bet-ticker",
    slaMin: 90,
    emptyOk: false,
    emptyState: "empty",
  },
  {
    name: "gslive",
    source: "gslive-tally",
    slaMin: 60,
    emptyOk: false,
    emptyState: "empty",
  },
] as const;

export type TypeKey = keyof typeof MIME;
export type StreamName = (typeof STREAMS)[number]["name"];
