/**
 * Owner-only Cloudflare Access application assertion verification.
 * Contract: https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/application-token/
 * Keys: https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/
 */
const KEY_CACHE_MS = 300_000;
const KEY_REFRESH_COOLDOWN_MS = 30_000;
const KEY_REQUEST_TIMEOUT_MS = 3_000;
const MAX_KEY_BODY_BYTES = 65_536;

function decodeTokenPart(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1)
    throw new Error("JWT_ENCODING");
  const binary = atob(
    value
      .replaceAll("-", "+")
      .replaceAll("_", "/")
      .padEnd(Math.ceil(value.length / 4) * 4, "="),
  );
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  if (
    btoa(binary)
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replace(/=+$/, "") !== value
  )
    throw new Error("JWT_ENCODING");
  return bytes;
}

function parseObject(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error("JWT_SHAPE");
  return value as Record<string, unknown>;
}

async function readKeyDocument(
  response: Response,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  if (!response.ok || response.redirected || !response.body)
    throw new Error("KEY_RESPONSE");
  const length = response.headers.get("content-length");
  if (
    length !== null &&
    (!/^\d+$/.test(length) || Number(length) > MAX_KEY_BODY_BYTES)
  )
    throw new Error("KEY_SIZE");
  const reader = response.body.getReader();
  const cancelRead = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancelRead, { once: true });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let text = "";
  try {
    for (;;) {
      if (signal.aborted) throw new Error("KEY_TIMEOUT");
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > MAX_KEY_BODY_BYTES) throw new Error("KEY_SIZE");
      text += decoder.decode(chunk.value, { stream: true });
    }
    text += decoder.decode();
    return parseObject(JSON.parse(text));
  } finally {
    signal.removeEventListener("abort", cancelRead);
    void reader.cancel().catch(() => {});
  }
}

export function createCollectorOwnerVerifier(
  config: { issuer: string; audience: string; owner: string },
  options: {
    fetchKeys?: (url: string) => Promise<Response>;
    now?: () => number;
  } = {},
): (token: string) => Promise<boolean> {
  const { issuer, audience, owner } = config;
  const configured =
    /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/.test(
      issuer,
    ) &&
    typeof audience === "string" &&
    audience.length > 0 &&
    audience.length <= 256 &&
    audience.trim() === audience &&
    typeof owner === "string" &&
    /^[^\s@]+@[^\s@]+$/.test(owner) &&
    owner.length <= 254;
  const now = options.now ?? Date.now;
  const keyUrl = `${issuer}/cdn-cgi/access/certs`;
  let keys = new Map<string, CryptoKey>();
  let fetchedAt = Number.NEGATIVE_INFINITY;
  let lastAttempt = Number.NEGATIVE_INFINITY;
  let inFlight: Promise<void> | undefined;

  async function refreshKeys(): Promise<void> {
    if (inFlight) return inFlight;
    const attemptTime = now();
    if (
      !Number.isFinite(attemptTime) ||
      attemptTime - lastAttempt < KEY_REFRESH_COOLDOWN_MS
    )
      throw new Error("KEY_COOLDOWN");
    lastAttempt = attemptTime;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error("KEY_TIMEOUT"));
      }, KEY_REQUEST_TIMEOUT_MS);
    });
    const operation = async () => {
      const response = options.fetchKeys
        ? await options.fetchKeys(keyUrl)
        : await fetch(keyUrl, {
            redirect: "error",
            signal: controller.signal,
            headers: { accept: "application/json" },
          });
      const document = await readKeyDocument(response, controller.signal);
      if (
        !Array.isArray(document.keys) ||
        !document.keys.length ||
        document.keys.length > 8
      )
        throw new Error("KEY_COUNT");
      const imported = new Map<string, CryptoKey>();
      for (const item of document.keys) {
        const key = parseObject(item);
        if (
          typeof key.kid !== "string" ||
          !key.kid ||
          key.kid.length > 256 ||
          imported.has(key.kid) ||
          key.kty !== "RSA" ||
          key.alg !== "RS256" ||
          key.use !== "sig" ||
          typeof key.n !== "string" ||
          typeof key.e !== "string" ||
          Object.hasOwn(key, "d")
        )
          throw new Error("KEY_SHAPE");
        const modulus = decodeTokenPart(key.n);
        if (
          modulus.length < 256 ||
          modulus.length > 1024 ||
          (modulus[0] ?? 0) < 128 ||
          key.e !== "AQAB"
        )
          throw new Error("KEY_STRENGTH");
        const importedKey = await crypto.subtle.importKey(
          "jwk",
          { kty: "RSA", n: key.n, e: key.e, alg: "RS256", ext: true },
          { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
          false,
          ["verify"],
        );
        imported.set(key.kid, importedKey);
      }
      return imported;
    };
    inFlight = (async () => {
      try {
        const imported = await Promise.race([operation(), deadline]);
        const completedAt = now();
        if (
          !Number.isFinite(completedAt) ||
          completedAt < attemptTime ||
          completedAt - attemptTime >= KEY_REQUEST_TIMEOUT_MS
        )
          throw new Error("KEY_TIMEOUT");
        keys = imported;
        fetchedAt = attemptTime;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        controller.abort();
        inFlight = undefined;
      }
    })();
    return inFlight;
  }

  return async (token) => {
    try {
      if (!configured || typeof token !== "string" || token.length > 16_384)
        return false;
      const parts = token.split(".");
      if (parts.length !== 3) return false;
      const decoder = new TextDecoder("utf-8", { fatal: true });
      const header = parseObject(
        JSON.parse(decoder.decode(decodeTokenPart(parts[0]!))),
      );
      const payload = parseObject(
        JSON.parse(decoder.decode(decodeTokenPart(parts[1]!))),
      );
      const signature = decodeTokenPart(parts[2]!);
      if (
        header.alg !== "RS256" ||
        // Access can omit typ (RFC 7519 §5.1). The app claim below is required.
        (Object.hasOwn(header, "typ") && header.typ !== "JWT") ||
        typeof header.kid !== "string" ||
        !header.kid ||
        header.kid.length > 256 ||
        Object.hasOwn(header, "crit") ||
        Object.hasOwn(header, "b64")
      )
        return false;
      const hasAudience =
        payload.aud === audience ||
        (Array.isArray(payload.aud) &&
          payload.aud.length === 1 &&
          payload.aud[0] === audience);
      if (
        payload.iss !== issuer ||
        !hasAudience ||
        payload.email !== owner ||
        payload.type !== "app" ||
        typeof payload.sub !== "string" ||
        !payload.sub.trim() ||
        payload.sub.length > 256 ||
        ["common_name", "service_token_id", "service_token_status"].some(
          (claim) => Object.hasOwn(payload, claim),
        )
      )
        return false;
      const validateTimes = () => {
        const current = now();
        if (!Number.isFinite(current)) return false;
        const seconds = current / 1000;
        const { exp, nbf, iat } = payload;
        return (
          typeof exp === "number" &&
          Number.isSafeInteger(exp) &&
          typeof nbf === "number" &&
          Number.isSafeInteger(nbf) &&
          typeof iat === "number" &&
          Number.isSafeInteger(iat) &&
          iat >= 0 &&
          nbf >= 0 &&
          iat <= seconds &&
          nbf <= seconds &&
          exp > seconds &&
          exp > iat &&
          exp > nbf
        );
      };
      if (!validateTimes()) return false;
      const current = now();
      if (
        current < fetchedAt ||
        current - fetchedAt >= KEY_CACHE_MS ||
        !keys.has(header.kid)
      )
        await refreshKeys();
      if (now() < fetchedAt || now() - fetchedAt >= KEY_CACHE_MS) return false;
      const key = keys.get(header.kid);
      if (!key) return false;
      const valid = await crypto.subtle.verify(
        "RSASSA-PKCS1-v1_5",
        key,
        signature,
        new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
      );
      return (
        valid &&
        validateTimes() &&
        now() >= fetchedAt &&
        now() - fetchedAt < KEY_CACHE_MS
      );
    } catch {
      return false;
    }
  };
}
