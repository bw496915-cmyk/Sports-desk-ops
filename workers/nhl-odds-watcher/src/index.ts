/**
 * Cloudflare Worker entrypoint for `nhl-watcher.bookdeskops.com` (`nhl-odds-watcher`).
 *
 * Routes:
 *   - `GET  /health`                 — unauthenticated non-PII status from R2 state
 *   - `GET  /report`                 — latest NHL pre-tip movement report (bearer)
 *   - `GET  /backtest`               — Nov 10-12 4C archive backtest report (bearer)
 *   - `GET  /alerts?date=YYYY-MM-DD` — NDJSON move-wave alerts (bearer)
 *   - `POST /run`                    — trigger one watcher tick immediately (bearer)
 *   - `scheduled()`                  — cron watcher (`*\/5 * * * *`)
 *
 * @file workers/nhl-odds-watcher/src/index.ts
 */

import {
  ALERTS_PREFIX,
  BACKTEST_REPORT_KEY,
  LATEST_REPORT_KEY,
  NhlWorkerWatcher,
  STATE_KEY,
  constantTimeBearerMatch,
} from "./watcher_runtime.ts";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function isValidYmd(raw: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(raw);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      const stateObj = await env.REPORTS_BUCKET.get(STATE_KEY);
      if (stateObj === null) {
        return jsonResponse({
          ok: true,
          service: "nhl-odds-watcher",
          initialized: false,
          state: null,
        });
      }
      try {
        const parsed: unknown = JSON.parse(await stateObj.text());
        return jsonResponse({
          ok: true,
          service: "nhl-odds-watcher",
          initialized: true,
          state: parsed,
        });
      } catch (err) {
        console.error("[nhl-odds-watcher] corrupt state JSON in /health:", err);
        return jsonResponse(
          { ok: false, error: "corrupt watcher state" },
          500,
        );
      }
    }

    // Fail closed if WATCHER_API_TOKEN is unconfigured (503) or invalid (401).
    if (!env.WATCHER_API_TOKEN || env.WATCHER_API_TOKEN.trim() === "") {
      return jsonResponse(
        { ok: false, error: "watcher_api_token_unconfigured" },
        503,
      );
    }

    const authorized = await constantTimeBearerMatch(
      request.headers.get("authorization"),
      env.WATCHER_API_TOKEN,
    );
    if (!authorized) {
      console.error(
        JSON.stringify({
          service: "nhl-odds-watcher",
          message: "unauthorized request",
          method: request.method,
          path: url.pathname,
        }),
      );
      return jsonResponse({ ok: false, error: "unauthorized" }, 401);
    }

    if (request.method === "GET" && url.pathname === "/report") {
      const obj = await env.REPORTS_BUCKET.get(LATEST_REPORT_KEY);
      if (obj === null) {
        return jsonResponse({ ok: false, error: "report_not_ready" }, 404);
      }
      return new Response(await obj.text(), {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        },
      });
    }

    if (request.method === "GET" && url.pathname === "/backtest") {
      const obj = await env.REPORTS_BUCKET.get(BACKTEST_REPORT_KEY);
      if (obj === null) {
        return jsonResponse({ ok: false, error: "backtest_not_ready" }, 404);
      }
      return new Response(await obj.text(), {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        },
      });
    }

    if (request.method === "GET" && url.pathname === "/alerts") {
      const dateParam =
        url.searchParams.get("date")?.trim() ??
        new Date().toISOString().slice(0, 10);
      if (!isValidYmd(dateParam)) {
        return jsonResponse({ ok: false, error: "invalid_date" }, 400);
      }
      const obj = await env.REPORTS_BUCKET.get(
        `${ALERTS_PREFIX}${dateParam}.ndjson`,
      );
      if (obj === null) {
        return new Response("", {
          status: 200,
          headers: {
            "content-type": "application/x-ndjson; charset=utf-8",
            "cache-control": "no-store",
          },
        });
      }
      return new Response(await obj.text(), {
        status: 200,
        headers: {
          "content-type": "application/x-ndjson; charset=utf-8",
          "cache-control": "no-store",
        },
      });
    }

    if (request.method === "POST" && url.pathname === "/run") {
      const summary = await NhlWorkerWatcher.runScheduledTick(env);
      return jsonResponse(summary);
    }

    return jsonResponse({ ok: false, error: "not_found" }, 404);
  },

  async scheduled(
    controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    const work = (async () => {
      try {
        const summary = await NhlWorkerWatcher.runScheduledTick(env, {
          cron: controller.cron,
          scheduledTime: controller.scheduledTime,
        });
        console.log(
          JSON.stringify({
            service: "nhl-odds-watcher",
            event: "scheduled_tick_complete",
            cron: controller.cron,
            scheduledTime: controller.scheduledTime,
            ...summary,
          }),
        );
      } catch (err) {
        console.error(
          JSON.stringify({
            service: "nhl-odds-watcher",
            event: "scheduled_tick_failed",
            cron: controller.cron,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
        throw err;
      }
    })();
    ctx.waitUntil(work);
    await work;
  },
};
