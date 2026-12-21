/**
 * Agent report UI sets Customer.ID from URL when AgentView=ON (customer/customer.js init).
 */

export function reportCustomerContextUrl(
  baseUrl: string,
  customerId: string,
): string {
  const base = baseUrl.replace(/\/$/, "");
  const params = new URLSearchParams({
    CustomerID: customerId.trim(),
    AgentView: "ON",
  });
  return `${base}/manager.html?${params.toString()}&v=${String(Date.now())}`;
}

/** In-page bootstrap after navigation (mirrors customer.js init path). */
export function buildReportCustomerContextExpression(
  customerId: string,
): string {
  const id = JSON.stringify(customerId.trim());
  return `(() => {
  sessionStorage.setItem("customerID", ${id});
  return { customerID: ${id}, agentView: "ON" };
})()`;
}

/**
 * Browser warm-up for the portal origin: `dns-prefetch` for the lookup and `preconnect` for the
 * TLS handshake the first XHR needs. Both are idempotent and the result is reported back, so a
 * caller can tell what was actually warmed instead of assuming it worked.
 */
export function buildDnsPrefetchExpression(baseUrl: string): string {
  const origin = JSON.stringify(new URL(baseUrl).origin);
  return `(() => {
  const href = ${origin};
  const rels = ["dns-prefetch", "preconnect"];
  const injected = [];
  for (const rel of rels) {
    if (document.querySelector('link[rel="' + rel + '"][href="' + href + '"]')) continue;
    const link = document.createElement("link");
    link.rel = rel;
    link.href = href;
    document.head.appendChild(link);
    injected.push(rel);
  }
  return { origin: href, injected };
})()`;
}

/** Minimal structural view: `Bun.WebView.evaluate` returns the expression's value. */
export interface EvaluableWebView {
  evaluate(expression: string): Promise<unknown>;
}

export interface PortalWarmupResult {
  readonly origin: string;
  /** Rel kinds actually injected this call; empty means the hints were already present. */
  readonly injected: readonly string[];
  /** Set when the expression could not be evaluated or returned an unexpected shape. */
  readonly error: string | null;
}

function originOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).origin;
  } catch {
    // ignore: fail-closed fallback return (baseUrl) when the guarded operation throws
    return baseUrl;
  }
}

/**
 * Warm the portal origin inside a live WebView: `dns-prefetch` plus `preconnect`, reporting what
 * was actually installed. Never throws — a warm-up failure must not abort a capture run, but it
 * must be visible in the caller's summary.
 */
export async function warmPortalOrigin(
  view: EvaluableWebView,
  baseUrl: string,
): Promise<PortalWarmupResult> {
  const origin = originOf(baseUrl);
  try {
    const raw = await view.evaluate(buildDnsPrefetchExpression(baseUrl));
    if (typeof raw !== "object" || raw === null) {
      return {
        origin,
        injected: [],
        error: "warm-up returned a non-object result",
      };
    }
    const record = raw as Record<string, unknown>;
    const injected = Array.isArray(record.injected)
      ? record.injected.filter(
          (entry): entry is string => typeof entry === "string",
        )
      : [];
    return {
      origin: typeof record.origin === "string" ? record.origin : origin,
      injected,
      error: null,
    };
  } catch (error) {
    return {
      origin,
      injected: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
