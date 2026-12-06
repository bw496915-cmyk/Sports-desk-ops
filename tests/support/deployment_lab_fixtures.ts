/**
 * @file tests/support/deployment_lab_fixtures.ts
 * @description Sanitized raw-evidence fixtures for the deployment decision system.
 * The payload shapes are captured service/rex shapes; values are synthetic.
 */

import {
  daemonEvidence,
  deploymentEvidence,
  dnsEvidence,
  gitEvidence,
  httpEvidence,
  journalEvidence,
  liveBetsEvidence,
  rexEvidence,
  statusEvidence,
  type HttpSnapshot,
} from "../../lib/deployment_lab/evidence.ts";
import type { RawEvidence } from "../../lib/deployment_lab/contracts.ts";

export const FIXTURE_NOW = "2026-12-06T22:00:00.000Z";
export const FRESH_AT = "2026-12-06T21:59:55.000Z";
export const STALE_AT = "2026-12-06T21:50:00.000Z";

function http(
  id: string,
  subject: string,
  overrides: Partial<HttpSnapshot> = {},
): RawEvidence {
  return httpEvidence(id, subject, {
    url: `https://fixture.invalid/${subject}`,
    status: 200,
    headers: { server: "cloudflare", "content-type": "text/html" },
    body: "<title>Scalar API Reference</title>",
    observedAt: FRESH_AT,
    collectedAt: FRESH_AT,
    ...overrides,
  });
}

function healthyDaemon(
  gitSha = "abc1234",
  observedAt = FRESH_AT,
  sample = "sample-0",
): RawEvidence {
  return daemonEvidence(
    {
      status: "ok",
      operationalStatus: "ok",
      dataStatus: "live",
      degradedReasons: [],
      checks: { pipelines: { r2Fresh: 4, r2Total: 4 } },
      version: { gitSha },
      upstreamSample: sample,
    },
    200,
    observedAt,
    observedAt,
  );
}

function healthyLive(
  generatedAt = FRESH_AT,
  observedAt = FRESH_AT,
): RawEvidence {
  return liveBetsEvidence(
    {
      dataSource: "db",
      fallbackUsed: false,
      pendingCount: 42,
      summary: { totalGames: 3, totalWagered: 1_000, totalToWin: 2_500 },
      provenance: { generatedAt, capturedAt: generatedAt },
    },
    200,
    observedAt,
    observedAt,
  );
}

export function baselineEvidence(
  observedAt = FRESH_AT,
  sample = "sample-0",
): RawEvidence[] {
  return [
    rexEvidence(
      {
        endpoint: "unix:///fixture/rex.sock",
        socketExists: true,
        whoami: { pid: 1, session_count: 1, rex_version: "fixture" },
        clients: {
          clients: [{ client_id: "client:app", info: { kind: "app" } }],
        },
        actionsOk: true,
        webClientStatus: 302,
        webClientLocation: "https://vercel.com/sso-api",
      },
      observedAt,
      observedAt,
    ),
    statusEvidence(
      "Pages token : present\nR2 S3 credentials : present\nR2 Edge Portal : HTTP 200\n",
      observedAt,
      observedAt,
    ),
    http("http-scalar", "scalar-docs", { observedAt, collectedAt: observedAt }),
    http("http-docs", "docs-domain", {
      body: "<title>Fantasy402 API Reference</title>",
      observedAt,
      collectedAt: observedAt,
    }),
    dnsEvidence(
      "dns-docs.bookdeskops.com",
      "docs.bookdeskops.com",
      ["203.0.113.10"],
      observedAt,
      observedAt,
    ),
    http("http-r2-graph", "r2-graph", {
      body: "<html>graph</html>",
      observedAt,
      collectedAt: observedAt,
    }),
    http("http-r2-spec", "r2-openapi", {
      headers: { server: "cloudflare", "content-type": "application/json" },
      body: '{"openapi":"3.1.0"}',
      observedAt,
      collectedAt: observedAt,
    }),
    deploymentEvidence(
      "abc1234",
      "sha256:fixture-artifact",
      "vps-systemd",
      observedAt,
      observedAt,
    ),
    healthyDaemon("abc1234", observedAt, sample),
    healthyLive(observedAt, observedAt),
    gitEvidence("abc1234", observedAt, observedAt),
    journalEvidence(
      { sshReachable: true, lines: ["sportsdesk-ops active"], error: null },
      observedAt,
      observedAt,
    ),
  ];
}

export function degradedEvidence(): RawEvidence[] {
  return [
    ...baselineEvidence().filter(
      (row) =>
        row.id !== "daemon-health" &&
        row.id !== "live-bets" &&
        row.id !== "git-tip" &&
        row.id !== "vps-journal" &&
        row.id !== "dx-status" &&
        row.id !== "http-docs" &&
        row.id !== "dns-docs.bookdeskops.com" &&
        row.id !== "http-r2-graph" &&
        row.id !== "http-r2-spec",
    ),
    statusEvidence(
      "Pages token : ⚠️ CLOUDFLARE_API_TOKEN unset\nR2 Edge Portal : HTTP 401\n",
      FRESH_AT,
      FRESH_AT,
    ),
    http("http-docs", "docs-domain", {
      status: 0,
      body: "could not resolve host",
      observedAt: FRESH_AT,
      collectedAt: FRESH_AT,
    }),
    dnsEvidence(
      "dns-docs.bookdeskops.com",
      "docs.bookdeskops.com",
      [],
      FRESH_AT,
      FRESH_AT,
    ),
    http("http-r2-graph", "r2-graph", {
      status: 401,
      body: "Unauthorized",
      observedAt: FRESH_AT,
      collectedAt: FRESH_AT,
    }),
    http("http-r2-spec", "r2-openapi", {
      status: 401,
      body: "Unauthorized",
      observedAt: FRESH_AT,
      collectedAt: FRESH_AT,
    }),
    daemonEvidence(
      {
        status: "degraded",
        operationalStatus: "degraded",
        dataStatus: "stale",
        degradedReasons: [
          {
            kind: "auth",
            severity: "warn",
            message: "GSLive session expired (Cloudflare blocks auto-mint)",
            action: "renew GSLive session",
          },
        ],
        checks: { pipelines: { r2Fresh: 2, r2Total: 4 } },
        version: { gitSha: "def5678" },
      },
      200,
      FRESH_AT,
      FRESH_AT,
    ),
    healthyLive(),
    gitEvidence("abc1234", FRESH_AT, FRESH_AT),
    journalEvidence(
      { sshReachable: false, lines: [], error: "connect timed out" },
      FRESH_AT,
      FRESH_AT,
    ),
  ];
}

export function redTeamAccessEvidence(): RawEvidence[] {
  const rows = baselineEvidence().filter(
    (row) =>
      row.id !== "http-scalar" &&
      row.id !== "http-docs" &&
      row.id !== "daemon-health",
  );
  return [
    ...rows,
    http("http-scalar", "scalar-docs", {
      status: 200,
      headers: {
        server: "cloudflare",
        location: "https://bookdeskops.cloudflareaccess.com/login",
      },
      body: "<title>Sign in with your account to access Vercel</title>",
    }),
    http("http-docs", "docs-domain", {
      status: 200,
      body: "<title>Cloudflare Access</title><p>Sign in</p>",
    }),
    daemonEvidence(
      {
        status: "degraded",
        operationalStatus: "degraded",
        dataStatus: "stale",
        degradedReasons: [{ message: "data is stale", severity: "warn" }],
        version: { gitSha: "abc1234" },
      },
      200,
      FRESH_AT,
      FRESH_AT,
    ),
  ];
}

export function redTeamAccessOnlyEvidence(): RawEvidence[] {
  const rows = baselineEvidence().filter(
    (row) => row.id !== "http-scalar" && row.id !== "http-docs",
  );
  return [
    ...rows,
    http("http-scalar", "scalar-docs", {
      status: 200,
      headers: {
        server: "cloudflare",
        location: "https://bookdeskops.cloudflareaccess.com/login",
      },
      body: "<title>Sign in with your account to access Vercel</title>",
    }),
    http("http-docs", "docs-domain", {
      status: 200,
      body: "<title>Cloudflare Access</title><p>Sign in</p>",
    }),
  ];
}

export function frozenWatermarkEvidence(): RawEvidence[] {
  return baselineEvidence().map((row) =>
    row.id === "live-bets"
      ? liveBetsEvidence(
          {
            dataSource: "db",
            fallbackUsed: false,
            activeSlate: true,
            pendingCount: 42,
            dataWindowMaxAt: "2026-12-06T21:15:00.000Z",
            provenance: { generatedAt: FRESH_AT, capturedAt: FRESH_AT },
          },
          200,
          FRESH_AT,
          FRESH_AT,
        )
      : row,
  );
}

export function edgeCacheHitEvidence(): RawEvidence[] {
  return baselineEvidence().map((row) =>
    row.id === "http-scalar"
      ? http("http-scalar", "scalar-docs", {
          headers: {
            server: "cloudflare",
            "cf-cache-status": "HIT",
            age: "420",
          },
          body: "<title>Scalar API Reference</title>",
        })
      : row,
  );
}

export function silentTruncationEvidence(): RawEvidence[] {
  return baselineEvidence().map((row) =>
    row.id === "live-bets"
      ? liveBetsEvidence(
          {
            dataSource: "db",
            fallbackUsed: false,
            activeSlate: true,
            pendingCount: 0,
            unresolvedGapCents: "0",
            provenance: { generatedAt: FRESH_AT, capturedAt: FRESH_AT },
          },
          200,
          FRESH_AT,
          FRESH_AT,
        )
      : row,
  );
}

export function reconciliationGapEvidence(): RawEvidence[] {
  return baselineEvidence().map((row) =>
    row.id === "live-bets"
      ? liveBetsEvidence(
          {
            dataSource: "db",
            fallbackUsed: false,
            activeSlate: true,
            pendingCount: 42,
            unresolvedGapCents: "7",
            provenance: { generatedAt: FRESH_AT, capturedAt: FRESH_AT },
          },
          200,
          FRESH_AT,
          FRESH_AT,
        )
      : row,
  );
}

export function clockSkewEvidence(): RawEvidence[] {
  const future = "2026-12-06T22:03:00.000Z";
  return baselineEvidence().map((row) =>
    row.id === "daemon-health" ? healthyDaemon("abc1234", future) : row,
  );
}

export function versionSkewEvidence(): RawEvidence[] {
  const rows = baselineEvidence().map((row) =>
    row.id === "daemon-health" ? healthyDaemon("def5678", FRESH_AT) : row,
  );
  return rows.map((row) =>
    row.id === "deployment-manifest"
      ? deploymentEvidence(
          "abc1234",
          "sha256:fixture-artifact",
          "vps-systemd",
          FRESH_AT,
          FRESH_AT,
          [
            {
              surface: "worker",
              gitSha: "abc1234",
              artifactHash: "sha256:worker",
              platformDeploymentId: "cf-worker-1",
              deployedAt: FRESH_AT,
            },
            {
              surface: "durable-object",
              gitSha: "abc1234",
              artifactHash: "sha256:do",
              platformDeploymentId: "cf-do-1",
              deployedAt: FRESH_AT,
            },
            {
              surface: "daemon",
              gitSha: "def5678",
              artifactHash: "sha256:daemon-old",
              platformDeploymentId: "launchd-daemon-old",
              deployedAt: FRESH_AT,
            },
            {
              surface: "pages",
              gitSha: "abc1234",
              artifactHash: "sha256:pages",
              platformDeploymentId: "cf-pages-1",
              deployedAt: FRESH_AT,
            },
          ],
        )
      : row,
  );
}

export function access302LoopEvidence(): RawEvidence[] {
  return baselineEvidence().map((row) => {
    if (row.id === "http-scalar") {
      return http("http-scalar", "scalar-docs", {
        status: 302,
        headers: {
          server: "cloudflare",
          location:
            "https://bookdeskops.cloudflareaccess.com/cdn-cgi/access/login",
        },
        body: "",
      });
    }
    if (row.id === "http-docs") {
      return http("http-docs", "docs-domain", {
        status: 302,
        headers: {
          server: "cloudflare",
          location:
            "https://bookdeskops.cloudflareaccess.com/cdn-cgi/access/login",
        },
        body: "",
      });
    }
    return row;
  });
}

export function staleEvidence(): RawEvidence[] {
  return baselineEvidence(STALE_AT);
}

export function staleDaemonEvidence(): RawEvidence[] {
  return baselineEvidence().map((row) =>
    row.id === "daemon-health" ? healthyDaemon("abc1234", STALE_AT) : row,
  );
}

export function unknownEvidence(): RawEvidence[] {
  return [
    rexEvidence(
      {
        endpoint: "unix:///fixture/rex.sock",
        socketExists: true,
        whoami: null,
        clients: null,
        actionsOk: true,
        webClientStatus: null,
        webClientLocation: null,
      },
      FRESH_AT,
      FRESH_AT,
    ),
  ];
}
