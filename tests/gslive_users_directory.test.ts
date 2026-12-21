import { describe, expect, test } from "bun:test";

import {
  GSLIVE_USERS_DETAIL_URL,
  GSLIVE_USERS_LIST_URL,
  GsliveUsersDirectoryError,
  buildUserDetailUrl,
  buildUsersListUrl,
  fetchGsliveUser,
  fetchGsliveUsersList,
  parseUsersListRow,
} from "../lib/gslive_users_directory.ts";
import { fetchSuspectedBotsReport } from "../lib/gslive_users_report.ts";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    // GSLive labels JSON as text/html; tests verify we parse by body, not header.
    headers: { "content-type": "text/html; charset=UTF-8" },
  });
}

describe("gslive_users_directory URL builders", () => {
  test("builds clean usersList URLs and omits empty/null/undefined params", () => {
    expect(buildUsersListUrl()).toBe(GSLIVE_USERS_LIST_URL);
    expect(
      buildUsersListUrl({
        agentNames: [" ADAM ", "", "null", "undefined", "ADAM", "WC214A"],
        groupNames: "   , undefined ",
        includeSubAgents: true,
        cacheBustMs: 1_795_607_529_000,
      }),
    ).toBe(
      `${GSLIVE_USERS_LIST_URL}?agentNames=ADAM%2CWC214A&includeSubAgents=true&t=1795607529000`,
    );
  });

  test("builds single-player detail URL with includeGroups=true by default and rejects blanks", () => {
    expect(buildUserDetailUrl(" WC9380_0 ")).toBe(
      `${GSLIVE_USERS_DETAIL_URL}?includeGroups=true&partnerUser=WC9380_0`,
    );
    expect(buildUserDetailUrl("DEC100", { includeGroups: false })).toBe(
      `${GSLIVE_USERS_DETAIL_URL}?includeGroups=false&partnerUser=DEC100`,
    );
    expect(() => buildUserDetailUrl("  ")).toThrow(GsliveUsersDirectoryError);
    expect(() => buildUserDetailUrl("undefined")).toThrow(
      GsliveUsersDirectoryError,
    );
  });
});

describe("fetchGsliveUsersList", () => {
  test("parses full directory rows, counts suspected bots, and exposes safe inspect summary", async () => {
    let seenUrl = "";
    const result = await fetchGsliveUsersList({
      cookieHeader: "GSID=test-session",
      sessionSource: "test",
      cacheBustMs: 123,
      fetchImpl: (url) => {
        seenUrl = url;
        return Promise.resolve(
          jsonResponse([
            {
              id: "2374924",
              username: "WC9380_0",
              isBlocked: "0",
              rejectAll: null,
              currency: "USD",
              platform: "GSLIVE",
              idPlayer: "2374924",
              regDate: "2025-12-12 08:13:28",
              store: "WISEGUYS",
              agent: "ADAM",
              language: "en",
              isSuspectedBot: "1",
              groupName: "ADAM",
              groupId: "900",
              kind: "agent",
            },
            {
              id: "2814988",
              username: "WC085",
              isBlocked: "1",
              rejectAll: "0",
              currency: "USD",
              platform: "GSLIVE",
              idPlayer: "2814988",
              regDate: "2026-09-05 15:27:48",
              store: "WISEGUYS",
              agent: "WC214A",
              language: "en",
              isSuspectedBot: "1",
              groupName: "WC085",
              groupId: "901",
              kind: "player",
            },
            {
              id: "1000001",
              username: "REGULAR1",
              isBlocked: "0",
              rejectAll: "0",
              currency: "USD",
              platform: "GSLIVE",
              idPlayer: "1000001",
              regDate: "2024-01-01 00:00:00",
              store: "WISEGUYS",
              agent: "MAIN",
              language: "en",
              isSuspectedBot: "0",
              groupName: "MAIN",
              groupId: "1",
              kind: "agent",
            },
          ]),
        );
      },
    });

    expect(seenUrl).toBe(`${GSLIVE_USERS_LIST_URL}?t=123`);
    expect(result.totalCount).toBe(3);
    expect(result.suspectedBotCount).toBe(2);
    expect(result.blockedCount).toBe(1);
    expect(result.suspectedBots.map((row) => row.partnerUserId)).toEqual([
      "WC9380_0",
      "WC085",
    ]);
    expect(result.rawSha256).toHaveLength(64);
    const inspected = Bun.inspect(result, { colors: false });
    expect(inspected).toContain(
      "GsliveUsersListResult(total=3, suspectedBots=2",
    );
    expect(inspected).not.toContain("WC9380_0");
  });

  test("distinguishes authoritative full-book roster from windowed users-report activity", async () => {
    const roster = await fetchGsliveUsersList({
      cookieHeader: "GSID=test-session",
      fetchImpl: () =>
        Promise.resolve(
          jsonResponse([
            {
              id: "1",
              username: "ACTIVE_BOT",
              agent: "ADAM",
              groupName: "ADAM",
              groupId: "10",
              kind: "agent",
              isSuspectedBot: "1",
              isBlocked: "0",
            },
            {
              id: "2",
              username: "DORMANT_BOT",
              agent: "WC214A",
              groupName: "DORMANT_BOT",
              groupId: "11",
              kind: "player",
              isSuspectedBot: "1",
              isBlocked: "0",
            },
          ]),
        ),
    });

    const windowed = await fetchSuspectedBotsReport({
      fromEpochSec: 1_795_000_000,
      toEpochSec: 1_795_600_000,
      cookieHeader: "GSID=test-session",
      fetchImpl: () =>
        Promise.resolve(
          jsonResponse([
            {
              userId: "1",
              partnerUserId: "ACTIVE_BOT",
              partnerId: 118,
              agent: "ADAM",
              groupName: "ADAM",
              isSuspectedBot: "1",
              wagerCount: "5",
              legCount: "5",
              bet: "500",
              risk: "550",
              toWin: "500",
              profit: "-120.5",
              premium: "0",
            },
          ]),
        ),
    });

    // Authoritative directory sees both bots; windowed report sees only the active one.
    expect(roster.suspectedBotCount).toBe(2);
    expect(windowed.rows).toHaveLength(1);
    expect(windowed.rows[0]?.partnerUserId).toBe("ACTIVE_BOT");
    expect(windowed.rows[0]?.riskUsd).toBe(550);
    expect(windowed.rows[0]?.profitUsd).toBe(-120.5);
  });

  test("fails closed on 401, HTML login page, and {e:1} refusal envelope", async () => {
    await expect(
      fetchGsliveUsersList({
        cookieHeader: "GSID=expired",
        fetchImpl: () =>
          Promise.resolve(
            jsonResponse(
              { e: 1, r: [], d: "Please login to your account" },
              401,
            ),
          ),
      }),
    ).rejects.toMatchObject({ code: "auth_expired" });

    await expect(
      fetchGsliveUsersList({
        cookieHeader: "GSID=expired",
        fetchImpl: () =>
          Promise.resolve(new Response("<html>login</html>", { status: 200 })),
      }),
    ).rejects.toMatchObject({ code: "invalid_response" });

    await expect(
      fetchGsliveUsersList({
        cookieHeader: "GSID=expired",
        fetchImpl: () =>
          Promise.resolve(
            jsonResponse(
              { e: 1, r: [], d: "Please login to your account" },
              200,
            ),
          ),
      }),
    ).rejects.toMatchObject({ code: "api_error" });
  });

  test("parseUsersListRow normalizes player_ prefix and drops malformed items", () => {
    expect(parseUsersListRow(null)).toBeNull();
    expect(parseUsersListRow({})).toBeNull();
    const row = parseUsersListRow({
      id: 42,
      username: "player_af12",
      isSuspectedBot: true,
      isBlocked: 0,
      rejectAll: "1",
    });
    expect(row?.partnerUserId).toBe("AF12");
    expect(row?.isSuspectedBot).toBe(true);
    expect(row?.rejectAll).toBe(true);
  });
});

describe("fetchGsliveUser", () => {
  test("parses player detail record and resolves assigned profile from allGroups", async () => {
    const detail = await fetchGsliveUser({
      partnerUser: "RB33272",
      cookieHeader: "GSID=test-session",
      sessionSource: "keychain",
      fetchImpl: () =>
        Promise.resolve(
          jsonResponse({
            id: "2822241",
            partnerUserID: "RB33272",
            username: "RB33272",
            regDate: "2026-09-09 14:19:40",
            rating: "0",
            totalEv: "-142.75",
            isSuspectedBot: "1",
            isBlocked: "0",
            frozenGroup: "1",
            comments: "watch live totals",
            sportGroup: "5001",
            allGroups: [
              {
                id: "100",
                groupName: "COLMCG50",
                kind: "agent",
                writable: true,
              },
              {
                id: "5001",
                groupName: "RB33272",
                kind: "player",
                writable: false,
              },
            ],
          }),
        ),
    });

    expect(detail.id).toBe("2822241");
    expect(detail.partnerUserId).toBe("RB33272");
    expect(detail.isSuspectedBot).toBe(true);
    expect(detail.isBlocked).toBe(false);
    expect(detail.frozenGroup).toBe(true);
    expect(detail.totalEv).toBe(-142.75);
    expect(detail.assignedProfileName).toBe("RB33272");
    expect(detail.assignedProfileKind).toBe("player");
    expect(detail.allGroups).toHaveLength(2);
    expect(detail.allGroups[1]?.writable).toBe(false);
    expect(Bun.inspect(detail, { colors: false })).toContain(
      "GsliveUserDetail(id=2822241, suspectedBot=true, blocked=false, profileKind=player, groups=2)",
    );
  });
});
