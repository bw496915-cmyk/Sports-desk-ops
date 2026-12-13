/**
 * Benchmark: lib/live_bets.ts hot paths, one phase per fresh process.
 * Usage: bun bench-live-bets.ts <build|dedupeParent|strip|toGame> [rows]
 */
import {
  buildArtifact,
  dedupeParentPendingTickets,
  stripPII,
  toLiveBetGame,
  type PendingRow,
} from "../lib/live_bets.ts";

const phase = Bun.argv[2] ?? "build";
const N = Number(Bun.argv[3] ?? 200_000);

let seed = 0x2f6e2b1;
const rnd = () => {
  seed = (seed + 0x6d2b79f5) >>> 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = <T>(arr: readonly T[]): T => arr[Math.floor(rnd() * arr.length)]!;

const SPORTS = [
  "Soccer              ",
  "Hockey              ",
  "Football            ",
  "Basketball          ",
  "Baseball            ",
] as const;
const SUBS = [
  "ENG PREM            ",
  "NHL                 ",
  "NFL                 ",
  "NBA                 ",
  "MLB                 ",
] as const;
const CHANNELS = ["Internet", "GSLIVE", "EZL - INTERNET"] as const;

function makeRows(n: number): PendingRow[] {
  const rows: PendingRow[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const dup = rnd() < 0.1 && i > 0;
    const ticket = dup
      ? rows[i - 1]!.TicketNumber
      : 700_000_000 + Math.floor(rnd() * 90_000_000);
    const cust = `C${10000 + Math.floor(rnd() * 4000)}_1`;
    rows[i] = {
      TicketNumber: ticket,
      WagerNumber: 1 + Math.floor(rnd() * 3),
      agentID: `AGENT${Math.floor(rnd() * 500)}   `,
      customerID: `${cust}     `,
      Login: `${cust}     `,
      NameFirst: "John Doe",
      Password: "not-a-real-secret",
      WagerStatus: "P",
      Outcome: "P",
      WagerType: rnd() < 0.8 ? "S" : "P",
      AmountWagered: Math.floor(rnd() * 1_000_000),
      ToWinAmount: Math.floor(rnd() * 1_200_000),
      Description: `${pick(SUBS).trim()} #${100000 + Math.floor(rnd() * 900)} Team${Math.floor(rnd() * 30)} -110 - For Game`,
      totalPicks: 1,
      PeriodDescription: "Game                ",
      SportType: pick(SPORTS),
      SportSubType: pick(SUBS),
      Team1ID: `Team${Math.floor(rnd() * 30)}`,
      Team2ID: `Team${Math.floor(rnd() * 30)}`,
      Team1RotNum: 100000 + Math.floor(rnd() * 900),
      Team2RotNum: 100000 + Math.floor(rnd() * 900),
      ChosenTeamID: `Team${Math.floor(rnd() * 30)}`,
      ShortName1: "Arsenal",
      ShortName2: "Liverpool",
      Team1FinalScore: 0,
      Team2FinalScore: 0,
      LogoTeam1: "Arsenal FC.png",
      LogoTeam2: "Liverpool FC.png",
      GameDateTime: "2026-11-01 11:30:00.000",
      AcceptedDateTime: "2026-10-31 21:26:44.917",
      PlacedOn: pick(CHANNELS),
      TicketWriter: pick(CHANNELS),
    } as PendingRow;
  }
  return rows;
}

const rows = makeRows(N);
const fns: Record<string, () => unknown> = {
  build: () => buildArtifact(rows, { operation: "bench", capturedAt: null }),
  dedupeParent: () => dedupeParentPendingTickets(rows),
  strip: () => rows.map(stripPII),
  toGame: () => rows.map((r) => toLiveBetGame(r)),
};
const fn = fns[phase];
if (!fn) throw new Error(`unknown phase ${phase}`);
fn(); // warmup
const times: number[] = [];
for (let i = 0; i < 5; i++) {
  const t0 = performance.now();
  fn();
  times.push(performance.now() - t0);
}
const sorted = [...times].sort((a, b) => a - b);
console.log(
  `${phase} rows=${N} min=${sorted[0]!.toFixed(1)}ms median=${sorted[2]!.toFixed(1)}ms runs=[${times.map((t) => t.toFixed(0)).join(",")}]`,
);
