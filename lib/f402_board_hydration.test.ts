import { describe, expect, test } from "bun:test";
import { sha256Hex } from "./shared_primitives.ts";
import { MatchupBoardIndex } from "./f402_ticker_telegram.ts";
import {
  type BoardHydrationFetch,
  DOMAIN_PARTNER_118,
  ENDPOINT_CONTRACTS,
  type MonotonicClock,
  OpsError,
  SealedR2Config,
  type WallClock,
  assertRemoteR2ObjectKey,
  extractBoardEntriesFromManagerPending,
  hydrateBoardFromR2Snapshot,
  hydrateMatchupBoardIndex,
  sigV4R2Fetch,
} from "./f402_board_hydration.ts";

const FIXED_NOW_MS = Date.parse("2026-12-13T21:10:00.000Z");
const FIXED_WALL_CLOCK: WallClock = { nowMs: () => FIXED_NOW_MS };
const FIXED_MONO_CLOCK: MonotonicClock = { nowNs: () => 1_000_000n };

function makeConfig(): SealedR2Config {
  return new SealedR2Config({
    accountId: "acct_test_123",
    bucket: "sportsdesk-ops-reports",
    accessKeyId: "AKIA_TEST_SECRET_KEY_ID",
    secretAccessKey: "super_secret_r2_signing_key_999",
  });
}

describe("f402_board_hydration", () => {
  test("redacts R2 credentials in Bun.inspect and JSON.stringify and validates endpoint origin", () => {
    const cfg = makeConfig();
    const inspected = Bun.inspect(cfg, { depth: 5 });
    const serialized = JSON.stringify(cfg);

    expect(inspected).not.toContain("AKIA_TEST_SECRET_KEY_ID");
    expect(inspected).not.toContain("super_secret_r2_signing_key_999");
    expect(inspected).toContain("[REDACTED_SECRET]");
    expect(serialized).not.toContain("super_secret_r2_signing_key_999");

    expect(
      () =>
        new SealedR2Config({
          accountId: "",
          bucket: "b",
          accessKeyId: "k",
          secretAccessKey: "s",
        }),
    ).toThrow(OpsError);

    expect(
      () =>
        new SealedR2Config({
          accountId: "acct",
          bucket: "b",
          accessKeyId: "k",
          secretAccessKey: "s",
          endpointOrigin: "https://pub-123.r2.dev",
        }),
    ).toThrow("*.r2.dev");

    expect(
      () =>
        new SealedR2Config({
          accountId: "acct",
          bucket: "b",
          accessKeyId: "k",
          secretAccessKey: "s",
          endpointOrigin: "http://acct.r2.cloudflarestorage.com",
        }),
    ).toThrow("https:");
  });

  test("rejects local .json/.jsonl/.sqlite paths and non-F402_MANAGER_PENDING contracts", async () => {
    const cfg = makeConfig();
    const board = new MatchupBoardIndex();

    for (const badPath of [
      "./local/board.json",
      "/etc/board.bin",
      "file:///tmp/board",
      "chunks/data.jsonl",
      "chunks/data.sqlite",
    ]) {
      expect(() => assertRemoteR2ObjectKey(badPath)).toThrow(
        "ERR_OPS_INVARIANT",
      );
    }

    // 1. Local file path rejected immediately before any I/O
    await expect(
      hydrateBoardFromR2Snapshot(
        cfg,
        board,
        FIXED_WALL_CLOCK,
        FIXED_MONO_CLOCK,
        {
          manifestKey: "./local/board.json",
        },
      ),
    ).rejects.toThrow("ERR_OPS_INVARIANT");

    // 2. Reporting plane contract rejected pre-read (before rows is even inspected)
    expect(() =>
      Reflect.apply(extractBoardEntriesFromManagerPending, undefined, [
        ENDPOINT_CONTRACTS.F402_REPORT_PENDING,
        null,
      ]),
    ).toThrow(OpsError);

    // 3. Partner 118 domain rejected pre-read
    const forged = {
      ...ENDPOINT_CONTRACTS.F402_MANAGER_PENDING,
      domainId: DOMAIN_PARTNER_118,
    };
    expect(() =>
      Reflect.apply(extractBoardEntriesFromManagerPending, undefined, [
        forged,
        null,
      ]),
    ).toThrow(OpsError);
  });

  test("hydrates MatchupBoardIndex from SigV4 R2 snapshot and overlays live Manager/getPending rows", async () => {
    const cfg = makeConfig();
    const chunkPayload = new TextEncoder().encode(
      JSON.stringify({
        entries: [
          {
            awayRot: 111,
            homeRot: 112,
            awayTeam: "New York Jets",
            homeTeam: "Miami Dolphins",
            subSport: "NFL",
          },
        ],
      }),
    );
    const chunkSha256 = sha256Hex(chunkPayload);
    const chunkKey = `chunks/${chunkSha256}.bin`;

    const manifestPayload = new TextEncoder().encode(
      JSON.stringify({
        schema_version: 1,
        generation_u32: 14,
        r2PublishedAtEpochMs: FIXED_NOW_MS - 30_000, // 30s old (within 15m SLA)
        dataWindowMaxEpochMs: FIXED_NOW_MS - 5_000,
        poison_bit: 0,
        circuit_state: "CLOSED",
        chunkKey,
        chunkSha256,
        entryCount: 1,
      }),
    );

    const seenAuthHeaders: string[] = [];
    const mockFetch: BoardHydrationFetch = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const auth = headers.get("authorization") ?? "";
      seenAuthHeaders.push(auth);
      expect(
        auth.startsWith(
          "AWS4-HMAC-SHA256 Credential=AKIA_TEST_SECRET_KEY_ID/20261213/auto/s3/aws4_request",
        ),
      ).toBe(true);
      expect(headers.get("accept-encoding")).toBe("identity");

      if (url.endsWith("/manifests/board-matchups/latest")) {
        return new Response(manifestPayload, {
          status: 200,
          headers: {
            "content-type": "application/json",
            etag: 'W/"etag-gen-14"',
          },
        });
      }
      if (url.endsWith(`/${chunkKey}`)) {
        return new Response(chunkPayload, {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        });
      }
      return new Response("Not Found", { status: 404 });
    };

    const initialBoard = new MatchupBoardIndex();
    const result = await hydrateMatchupBoardIndex(
      cfg,
      initialBoard,
      FIXED_WALL_CLOCK,
      FIXED_MONO_CLOCK,
      {
        fetchImpl: mockFetch,
        pendingContract: ENDPOINT_CONTRACTS.F402_MANAGER_PENDING,
        pendingRows: [
          // Expanded F402 row from Dec 13 capture
          {
            TicketNumber: 1093277605,
            WagerType: "S",
            Game: "Los Angeles Rams / San Francisco 49ers",
            Selection: "NFL                  - 125 Game Spread",
          },
          // Structured Team1/Team2 row with +5000 alt rotation
          {
            TicketNumber: 1093353094,
            WagerType: "S",
            Team1Name: "New York Giants",
            Team2Name: "Seattle Seahawks",
            Team1RotNum: 5123,
            Team2RotNum: 5124,
          },
          // Casino & contest rows ignored cleanly
          {
            TicketNumber: 999,
            WagerType: "C",
            SportType: "CASINO",
          },
          {
            TicketNumber: 1000,
            WagerType: "A",
            SportType: "VIRTUAL",
          },
        ],
      },
    );

    expect(seenAuthHeaders).toHaveLength(2);
    expect(result.unchanged).toBe(false);
    expect(result.eTag).toBe('"etag-gen-14"');
    expect(result.generationU32).toBe(14);
    expect(result.r2EntryCount).toBe(1);
    expect(result.pendingOverlayCount).toBe(2);

    // 1. R2-seeded Jets matchup resolves collapsed single ("New York Jets +3 -105")
    expect(
      result.boardIndex.resolveCompactSingleEvent({
        SummaryLine: "New York Jets +3 -105",
      }),
    ).toBe("New York Jets / Miami Dolphins");
    // 2. Pending-overlaid Rams matchup resolves collapsed ML single ("Los Angeles RamsML +200")
    expect(
      result.boardIndex.resolveCompactSingleEvent({
        SummaryLine: "Los Angeles RamsML +200",
      }),
    ).toBe("Los Angeles Rams / San Francisco 49ers");
    // 3. Pending-overlaid Giants matchup resolves +5000 rotation
    expect(result.boardIndex.lookupByRotation(5123)).toBe(
      "New York Giants / Seattle Seahawks",
    );
  });

  test("short-circuits on HTTP 304 ETag match and fails closed on stale, poison, HTML trap, or SHA-256 mismatch", async () => {
    const cfg = makeConfig();
    const existingBoard = new MatchupBoardIndex();
    existingBoard.upsert({
      awayRot: 101,
      awayTeam: "Team A",
      homeTeam: "Team B",
    });

    // 1. HTTP 304 preserves existing board untouched when no pending rows exist
    const res304 = await hydrateBoardFromR2Snapshot(
      cfg,
      existingBoard,
      FIXED_WALL_CLOCK,
      FIXED_MONO_CLOCK,
      {
        prevETag: '"etag-gen-14"',
        fetchImpl: async (_input, init) => {
          const h = new Headers(init?.headers);
          expect(h.get("if-none-match")).toBe('"etag-gen-14"');
          return new Response(null, {
            status: 304,
            headers: { etag: 'W/"etag-gen-14"' },
          });
        },
      },
    );
    expect(res304.unchanged).toBe(true);
    expect(res304.eTag).toBe('"etag-gen-14"');
    expect(res304.boardIndex).toBe(existingBoard);

    // 2. Stale R2 manifest (> 15m) rejected without mutating existingBoard
    await expect(
      hydrateBoardFromR2Snapshot(
        cfg,
        existingBoard,
        FIXED_WALL_CLOCK,
        FIXED_MONO_CLOCK,
        {
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                schema_version: 1,
                generation_u32: 10,
                r2PublishedAtEpochMs: FIXED_NOW_MS - 20 * 60 * 1000,
                dataWindowMaxEpochMs: FIXED_NOW_MS - 20 * 60 * 1000,
                poison_bit: 0,
                circuit_state: "CLOSED",
                chunkKey: `chunks/${"a".repeat(64)}.bin`,
                chunkSha256: "a".repeat(64),
                entryCount: 0,
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
        },
      ),
    ).rejects.toThrow("stale");

    // 3. Poison bit & open circuit rejected
    await expect(
      hydrateBoardFromR2Snapshot(
        cfg,
        existingBoard,
        FIXED_WALL_CLOCK,
        FIXED_MONO_CLOCK,
        {
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                schema_version: 1,
                generation_u32: 10,
                r2PublishedAtEpochMs: FIXED_NOW_MS - 1_000,
                dataWindowMaxEpochMs: FIXED_NOW_MS - 1_000,
                poison_bit: 1,
                circuit_state: "CLOSED",
                chunkKey: `chunks/${"a".repeat(64)}.bin`,
                chunkSha256: "a".repeat(64),
                entryCount: 0,
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
        },
      ),
    ).rejects.toThrow("poison_bit");

    // 4. BOM + HTML-on-200 login trap rejected
    const bomHtml = new Uint8Array([
      0xef,
      0xbb,
      0xbf,
      ...new TextEncoder().encode("  <html><body>Sign in</body></html>"),
    ]);
    await expect(
      hydrateBoardFromR2Snapshot(
        cfg,
        existingBoard,
        FIXED_WALL_CLOCK,
        FIXED_MONO_CLOCK,
        {
          fetchImpl: async () =>
            new Response(bomHtml, {
              status: 200,
              headers: { "content-type": "application/octet-stream" },
            }),
        },
      ),
    ).rejects.toThrow("login trap");

    // 5. Chunk SHA-256 digest mismatch throws ERR_DOD_WIRE_VERSION
    const validChunk = new TextEncoder().encode("[]");
    const wrongSha = "b".repeat(64);
    await expect(
      hydrateBoardFromR2Snapshot(
        cfg,
        existingBoard,
        FIXED_WALL_CLOCK,
        FIXED_MONO_CLOCK,
        {
          fetchImpl: async (input) => {
            const url = String(input);
            if (url.endsWith("/manifests/board-matchups/latest")) {
              return new Response(
                JSON.stringify({
                  schema_version: 1,
                  generation_u32: 15,
                  r2PublishedAtEpochMs: FIXED_NOW_MS - 1_000,
                  dataWindowMaxEpochMs: FIXED_NOW_MS - 1_000,
                  poison_bit: 0,
                  circuit_state: "CLOSED",
                  chunkKey: `chunks/${wrongSha}.bin`,
                  chunkSha256: wrongSha,
                  entryCount: 0,
                }),
                {
                  status: 200,
                  headers: { "content-type": "application/json" },
                },
              );
            }
            return new Response(validChunk, { status: 200 });
          },
        },
      ),
    ).rejects.toThrow("ERR_DOD_WIRE_VERSION");

    // Existing board remains intact after all failed hydrations
    expect(existingBoard.lookupByRotation(101)).toBe("Team A / Team B");
  });

  test("sigV4R2Fetch signs PUT bodies, session tokens, RFC 3986 keys, and rejects invalid clocks", async () => {
    const cfg = new SealedR2Config({
      accountId: "acct_test_123",
      bucket: "sportsdesk-ops-reports",
      accessKeyId: "AKIA_TEST_KEY",
      secretAccessKey: "secret_signing_key",
      sessionToken: "temp_sts_token_abc",
    });

    await expect(
      sigV4R2Fetch(cfg, "GET", "chunks/ok.bin", { nowMs: () => 0 }),
    ).rejects.toThrow("Invalid WallClock.nowMs()");
    await expect(
      sigV4R2Fetch(cfg, "GET", "chunks/ok.bin", { nowMs: () => Number.NaN }),
    ).rejects.toThrow("Invalid WallClock.nowMs()");

    const payload = new TextEncoder().encode("hello-r2");
    const expectedHash = sha256Hex(payload);
    let capturedUrl = "";
    let capturedAuth = "";
    let capturedToken = "";
    let capturedPayloadHash = "";
    let capturedMethod = "";

    const resp = await sigV4R2Fetch(
      cfg,
      "PUT",
      "chunks/team a!b(c).bin",
      FIXED_WALL_CLOCK,
      {
        body: payload,
        extraHeaders: { "x-custom-meta": "42" },
        fetchImpl: async (input, init) => {
          capturedUrl = String(input);
          capturedMethod = init?.method ?? "";
          const h = new Headers(init?.headers);
          capturedAuth = h.get("authorization") ?? "";
          capturedToken = h.get("x-amz-security-token") ?? "";
          capturedPayloadHash = h.get("x-amz-content-sha256") ?? "";
          expect(h.get("x-custom-meta")).toBe("42");
          return new Response("ok", { status: 200 });
        },
      },
    );

    expect(resp.status).toBe(200);
    expect(capturedMethod).toBe("PUT");
    expect(capturedUrl).toBe(
      "https://acct_test_123.r2.cloudflarestorage.com/sportsdesk-ops-reports/chunks/team%20a%21b%28c%29.bin",
    );
    expect(capturedToken).toBe("temp_sts_token_abc");
    expect(capturedPayloadHash).toBe(expectedHash);
    expect(capturedAuth).toContain(
      "SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token;x-custom-meta",
    );
  });

  test("rejects invalid manifest fields, chunk shapes, and HTTP errors fail-closed", async () => {
    const cfg = makeConfig();
    const board = new MatchupBoardIndex();

    const makeManifestResp = (overrides: Record<string, unknown>) =>
      new Response(
        JSON.stringify({
          schema_version: 1,
          generation_u32: 4,
          r2PublishedAtEpochMs: FIXED_NOW_MS - 1_000,
          dataWindowMaxEpochMs: FIXED_NOW_MS - 1_000,
          poison_bit: 0,
          circuit_state: "CLOSED",
          chunkKey: `chunks/${"a".repeat(64)}.bin`,
          chunkSha256: "a".repeat(64),
          entryCount: 0,
          ...overrides,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    for (const [label, overrides, expectedError] of [
      ["schema_version", { schema_version: 2 }, "schema_version=2"],
      ["generation_u32", { generation_u32: 0 }, "generation_u32"],
      ["circuit_state", { circuit_state: "OPEN" }, "circuit_state=OPEN"],
      ["chunkKey prefix", { chunkKey: "other/abc.bin" }, "chunks/"],
      ["chunkSha256 hex", { chunkSha256: "not-hex" }, "chunkSha256"],
      ["entryCount cap", { entryCount: 9999 }, "exceeds maxEntries"],
    ] as const) {
      await expect(
        hydrateBoardFromR2Snapshot(
          cfg,
          board,
          FIXED_WALL_CLOCK,
          FIXED_MONO_CLOCK,
          {
            maxEntries: 50,
            fetchImpl: async () => makeManifestResp(overrides),
          },
        ),
      ).rejects.toThrow(expectedError);
      expect(label.length).toBeGreaterThan(0);
    }

    // HTML content-type trap on manifest response
    await expect(
      hydrateBoardFromR2Snapshot(
        cfg,
        board,
        FIXED_WALL_CLOCK,
        FIXED_MONO_CLOCK,
        {
          fetchImpl: async () =>
            new Response("{}", {
              status: 200,
              headers: { "content-type": "text/html; charset=utf-8" },
            }),
        },
      ),
    ).rejects.toThrow("HTML Content-Type");

    // Non-2xx manifest response & empty/malformed JSON
    await expect(
      hydrateBoardFromR2Snapshot(
        cfg,
        board,
        FIXED_WALL_CLOCK,
        FIXED_MONO_CLOCK,
        {
          fetchImpl: async () => new Response("nope", { status: 503 }),
        },
      ),
    ).rejects.toThrow("HTTP 503");

    await expect(
      hydrateBoardFromR2Snapshot(
        cfg,
        board,
        FIXED_WALL_CLOCK,
        FIXED_MONO_CLOCK,
        {
          fetchImpl: async () =>
            new Response(new Uint8Array(0), { status: 200 }),
        },
      ),
    ).rejects.toThrow("empty payload");

    await expect(
      hydrateBoardFromR2Snapshot(
        cfg,
        board,
        FIXED_WALL_CLOCK,
        FIXED_MONO_CLOCK,
        {
          fetchImpl: async () => new Response("{bad", { status: 200 }),
        },
      ),
    ).rejects.toThrow("malformed JSON");

    // Chunk array payload, entryCount mismatch, and invalid entry fields
    const badEntryChunk = new TextEncoder().encode(
      JSON.stringify([{ awayTeam: "Rams", homeTeam: "" }]),
    );
    const badEntrySha = sha256Hex(badEntryChunk);
    await expect(
      hydrateBoardFromR2Snapshot(
        cfg,
        board,
        FIXED_WALL_CLOCK,
        FIXED_MONO_CLOCK,
        {
          fetchImpl: async (input) => {
            if (String(input).endsWith("/manifests/board-matchups/latest")) {
              return makeManifestResp({
                chunkKey: `chunks/${badEntrySha}.bin`,
                chunkSha256: badEntrySha,
                entryCount: 1,
              });
            }
            return new Response(badEntryChunk, { status: 200 });
          },
        },
      ),
    ).rejects.toThrow("non-empty awayTeam and homeTeam");

    const mismatchChunk = new TextEncoder().encode(
      JSON.stringify([
        { awayTeam: "Bears", homeTeam: "Packers", awayRot: 301 },
      ]),
    );
    const mismatchSha = sha256Hex(mismatchChunk);
    await expect(
      hydrateBoardFromR2Snapshot(
        cfg,
        board,
        FIXED_WALL_CLOCK,
        FIXED_MONO_CLOCK,
        {
          fetchImpl: async (input) => {
            if (String(input).endsWith("/manifests/board-matchups/latest")) {
              return makeManifestResp({
                chunkKey: `chunks/${mismatchSha}.bin`,
                chunkSha256: mismatchSha,
                entryCount: 2,
              });
            }
            return new Response(mismatchChunk, { status: 200 });
          },
        },
      ),
    ).rejects.toThrow("entry count");
  });

  test("extractBoardEntriesFromManagerPending handles aliases, caps, and HTTP 304 + overlay commits", async () => {
    const entries = extractBoardEntriesFromManagerPending(
      ENDPOINT_CONTRACTS.F402_MANAGER_PENDING,
      [
        {
          wagerType: "S",
          sport: "BASKETBALL",
          subSport: "NBA",
          team1: "Boston Celtics",
          team2: "New York Knicks",
          awayRot: "5501",
        },
        {
          wagerType: "S",
          matchup: "Colorado Avalanche / Dallas Stars",
          selection: "NHL - 51 Game Total",
        },
        // Non-delimited Game strings ignored safely without failing batch
        {
          wagerType: "S",
          game: "SingleTeamWithoutSlash",
        },
      ],
    );
    expect(entries).toEqual([
      {
        awayTeam: "Boston Celtics",
        homeTeam: "New York Knicks",
        awayRot: 501,
        subSport: "NBA",
      },
      {
        awayTeam: "Colorado Avalanche",
        homeTeam: "Dallas Stars",
        awayRot: 51,
        subSport: "NHL",
      },
    ]);

    expect(() =>
      extractBoardEntriesFromManagerPending(
        ENDPOINT_CONTRACTS.F402_MANAGER_PENDING,
        [{}, {}],
        1,
      ),
    ).toThrow("exceeds maxRows");

    // HTTP 304 with live pending overlay still registers the new overlay
    const cfg = makeConfig();
    const board = new MatchupBoardIndex();
    board.upsert({
      awayRot: 101,
      awayTeam: "Buffalo Bills",
      homeTeam: "Miami Dolphins",
    });

    const combined = await hydrateMatchupBoardIndex(
      cfg,
      board,
      FIXED_WALL_CLOCK,
      FIXED_MONO_CLOCK,
      {
        prevETag: '"gen-14"',
        pendingContract: ENDPOINT_CONTRACTS.F402_MANAGER_PENDING,
        pendingRows: [
          {
            WagerType: "S",
            Team1Name: "Boston Celtics",
            Team2Name: "New York Knicks",
            Team1RotNum: 5501,
          },
        ],
        fetchImpl: async () =>
          new Response(null, { status: 304, headers: { etag: '"gen-14"' } }),
      },
    );
    expect(combined.unchanged).toBe(true);
    expect(combined.pendingOverlayCount).toBe(1);
    expect(combined.boardIndex.lookupByRotation(501)).toBe(
      "Boston Celtics / New York Knicks",
    );
    expect(combined.boardIndex.lookupByRotation(101)).toBe(
      "Buffalo Bills / Miami Dolphins",
    );
  });
});
