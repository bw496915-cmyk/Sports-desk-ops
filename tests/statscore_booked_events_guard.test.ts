import { describe, expect, test } from "bun:test";

import {
  guardStatscoreBookedEvents,
  guardStatscoreBookedEventsResponse,
} from "../lib/statscore_booked_events_guard.ts";

const ACTIVE_BODY = `{"statscoreActive":true,"events":[{"id":1},{"id":2}]}`;
const INACTIVE_BODY = `{"statscoreActive":false,"events":[]}`;
const API_404_BODY = `{"internal_code":12,"message":"No booked events"}`;
const PROXY_404_BODY = `<!DOCTYPE html><html><head><title>404 Not Found</title></head><body>nginx</body></html>`;

describe("guardStatscoreBookedEvents", () => {
  test("2xx JSON with statscoreActive true passes the gate", () => {
    expect(guardStatscoreBookedEvents(200, ACTIVE_BODY)).toEqual({
      kind: "active",
    });
  });

  test("string and numeric truthy spellings also pass", () => {
    expect(
      guardStatscoreBookedEvents(200, `{"statscoreActive":"true"}`),
    ).toEqual({
      kind: "active",
    });
    expect(guardStatscoreBookedEvents(200, `{"statscoreActive":1}`)).toEqual({
      kind: "active",
    });
    expect(
      guardStatscoreBookedEvents(200, `{"statscoreActive" : true}`),
    ).toEqual({
      kind: "active",
    });
  });

  test("statscoreActive false or absent is inactive, never active", () => {
    expect(guardStatscoreBookedEvents(200, INACTIVE_BODY)).toEqual({
      kind: "inactive",
    });
    expect(guardStatscoreBookedEvents(200, `{"events":[]}`)).toEqual({
      kind: "inactive",
    });
    expect(guardStatscoreBookedEvents(200, `{"statscoreActive":0}`)).toEqual({
      kind: "inactive",
    });
  });

  test("API JSON 404 with internal_code 12 is api-not-found, distinct from proxy HTML 404", () => {
    expect(guardStatscoreBookedEvents(404, API_404_BODY)).toEqual({
      kind: "api-not-found",
    });
    expect(
      guardStatscoreBookedEvents(404, `  {"internal_code" : 12 }`),
    ).toEqual({
      kind: "api-not-found",
    });
    expect(guardStatscoreBookedEvents(404, PROXY_404_BODY)).toEqual({
      kind: "proxy-not-found",
    });
    // Leading whitespace before '<' still classifies as HTML.
    expect(guardStatscoreBookedEvents(404, ` \n${PROXY_404_BODY}`)).toEqual({
      kind: "proxy-not-found",
    });
  });

  test("other JSON errors stay api-error with their internal_code", () => {
    expect(guardStatscoreBookedEvents(404, `{"internal_code":7}`)).toEqual({
      kind: "api-error",
      internalCode: 7,
    });
    expect(guardStatscoreBookedEvents(500, `{"internal_code":12}`)).toEqual({
      kind: "api-error",
      internalCode: 12,
    });
    expect(guardStatscoreBookedEvents(503, `{"error":"down"}`)).toEqual({
      kind: "api-error",
      internalCode: null,
    });
  });

  test("HTML bodies are proxy errors at any other status, including 200 soft pages", () => {
    expect(guardStatscoreBookedEvents(200, PROXY_404_BODY)).toEqual({
      kind: "proxy-error",
    });
    expect(guardStatscoreBookedEvents(502, PROXY_404_BODY)).toEqual({
      kind: "proxy-error",
    });
  });

  test("stateless verdicts are the identical frozen singleton object (zero-allocation)", () => {
    const a = guardStatscoreBookedEvents(200, ACTIVE_BODY);
    const b = guardStatscoreBookedEvents(
      200,
      `{"statscoreActive":true,"events":[1,2,3]}`,
    );
    expect(a).toBe(b);
    expect(Object.isFrozen(a)).toBe(true);
    const p1 = guardStatscoreBookedEvents(404, PROXY_404_BODY);
    const p2 = guardStatscoreBookedEvents(
      404,
      "<html>different proxy page</html>",
    );
    expect(p1).toBe(p2);
  });

  test("response wrapper reads the body once and classifies identically", async () => {
    const gate = await guardStatscoreBookedEventsResponse(
      new Response(API_404_BODY, { status: 404 }),
    );
    expect(gate).toEqual({ kind: "api-not-found" });
    const active = await guardStatscoreBookedEventsResponse(
      new Response(ACTIVE_BODY, { status: 200 }),
    );
    expect(active).toEqual({ kind: "active" });
  });

  test("adversarial bodies: internal_code as string, missing colon, empty body", () => {
    // String-coded 12 is not the numeric API code 12 → api-error, no code.
    expect(guardStatscoreBookedEvents(404, `{"internal_code":"12"}`)).toEqual({
      kind: "api-error",
      internalCode: null,
    });
    expect(guardStatscoreBookedEvents(404, `{"internal_code"}`)).toEqual({
      kind: "api-error",
      internalCode: null,
    });
    expect(guardStatscoreBookedEvents(200, "")).toEqual({ kind: "inactive" });
    expect(guardStatscoreBookedEvents(404, "")).toEqual({
      kind: "api-error",
      internalCode: null,
    });
  });
});
