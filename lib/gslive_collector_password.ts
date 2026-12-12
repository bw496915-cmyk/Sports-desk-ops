/** Only a report-verified replacement may enter the owner's fixed Keychain service. */
import { verifyManagerSignin } from "./gslive_auto_session.ts";
import { GSID_SECRET, GANCHROW_SESSION_SECRET } from "./manager_session.ts";
import { getSecretBounded, setSecretBounded } from "./secrets.ts";
import {
  buildBetReportPayload,
  fetchBetReportRowsFromPayload,
} from "../scripts/fetch-bet-tally.ts";

interface ManagerAccess {
  read(name: string): Promise<string | null>;
  save(name: string, value: string): Promise<void>;
  request: typeof fetch;
}
const manager: ManagerAccess = {
  read: (name) =>
    getSecretBounded(Bun.secrets, { service: GSID_SECRET.service, name }, 5000),
  save: (name, value) =>
    setSecretBounded(
      Bun.secrets,
      { service: GSID_SECRET.service, name, value, persist: "local" as const },
      5000,
    ),
  request: Object.assign(
    async (url: Parameters<typeof fetch>[0], init?: RequestInit) =>
      fetch(url, { ...init, proxy: false, redirect: "manual" }),
    { preconnect: fetch.preconnect },
  ),
};

export async function updateGsliveCollectorPassword(
  password: string,
  access = manager,
) {
  if (
    !password ||
    Array.from(password).some(
      (c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127,
    )
  )
    return "rejected";
  let failure:
    "keychain_read" | "signin_failed" | "report_failed" | "keychain_write" =
    "keychain_read";
  try {
    const username = await access.read("GSLIVE_USERNAME");
    if (!username) return failure;
    failure = "signin_failed";
    const { verified } = await verifyManagerSignin(access.request, {
      get: async (name) => (name === "GSLIVE_USERNAME" ? username : password),
    });
    failure = "report_failed";
    const to = Math.floor(Date.now() / 1000);
    await fetchBetReportRowsFromPayload({
      cookieHeader: "GSID=" + verified.gsid,
      sessionGate: verified.gate,
      fetchImpl: access.request,
      payload: buildBetReportPayload({
        fromEpochSec: to - 3600,
        toEpochSec: to,
        dateFilterBy: "calcTime",
      }),
      timeoutMs: 15000,
    });
    failure = "keychain_read";
    if ((await access.read("GSLIVE_USERNAME")) !== username) return failure;
    failure = "keychain_write";
    // The verified session is usable even if a later Keychain write fails.
    const commit = async (name: string, value: string) => {
      await access.save(name, value);
      if ((await access.read(name)) !== value)
        throw new Error("ERR_MANAGER_PERSISTENCE");
    };
    if (verified.gate)
      await commit(GANCHROW_SESSION_SECRET.name, verified.gate);
    await commit(GSID_SECRET.name, verified.gsid);
    await commit("GSLIVE_PASSWORD", password);
    return "saved";
  } catch {
    return failure;
  }
}
