/**
 * @file bet_ticker_html.ts
 * @description Parse the server-rendered bet-ticker table and load either that HTML or the
 * `getBetTicker` JSON capture through one entry point.
 *
 * The table row is:
 *   `<tr data-vip data-risk data-wager-number>`
 *   `<td>AgentID</td><td>Straight|Parlay|…</td><td>AgentLogin</td>`
 *   `<td class="col-desc">G320201427Basketball - …</td>`
 *   `<td>Risk</td><td>To Win</td><td>GSLIVE|Internet|…</td><td class="time-col">9:55:08 PM</td>`
 *
 * The agent and agent-login cells are deliberately never stored: the parser reads only the
 * type, description, writer, time and `data-*` attributes. HTML amounts are display-only, so
 * `stake` stays `null` and `amountSource` says `html-display`; `loadCapture` applies
 * `currencyScale` only to the JSON path.
 */

import { decodeEntities, stripNonContent } from "./ticket_html.ts";
import { getTicketInternal, setTicketInternal } from "./ticket_internal.ts";
import {
  normalizeLeg,
  normalizeTicket,
  type NormalizedTicket,
  type NormalizedTicketLeg,
} from "./live_ticket_view.ts";
import { parseShortDesc, readWagerListArtifact } from "./live_wagers.ts";

export interface HtmlBetTicket {
  readonly wagerNumber: string;
  /** Trimmed writer cell (`GSLIVE`, `Internet`, …). */
  readonly source: string;
  /** The HTML "Type" column: `Straight`, `Parlay`, `Prop`, `Teaser`. Not a wire code. */
  readonly ticketStructure: string;
  /** The same display label, for callers that use the normalized ticket field name. */
  readonly wagerTypeLabel: string;
  readonly timeOnly: string | null;
  /** `G320198818` / `#500016` → the digits only. */
  readonly descCode: string | null;
  /** HTML amounts are display-only until reconciled with the JSON ticker. */
  readonly stake: null;
  readonly amountSource: "html-display";
  readonly legs: readonly NormalizedTicketLeg[];
  readonly vip: boolean;
  readonly live: boolean;
}

export interface LoadCaptureOptions {
  /** Applied to JSON amounts only; the HTML table never produces a numeric stake. */
  readonly currencyScale?: number;
}

export interface LoadedJsonTicket extends NormalizedTicket {
  readonly amountSource: "json";
}

export interface CaptureProvenance {
  readonly file: string;
  readonly source: string;
  readonly capturedAt: string | null;
}

export interface LoadedCapture {
  readonly format: "html" | "json";
  readonly tickets: readonly (HtmlBetTicket | LoadedJsonTicket)[];
  readonly provenance: CaptureProvenance;
}

/** Decode repeatedly: the portal sometimes double-encodes `&amp;#038;aacute;`. */
function decodeDeep(text: string): string {
  let current = text;
  for (let pass = 0; pass < 5; pass++) {
    const next = decodeEntities(current);
    if (next === current) return current;
    current = next;
  }
  return current;
}

function cellText(html: string): string {
  return decodeDeep(html.replace(/<[^>]*>/g, " "))
    .replace(/\u00a0/g, " ")
    .replace(/\u0000/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Strip row markup, treat only `<br>` as a leg boundary, decode and drop the portal's `Top` lines. */
function descriptionText(html: string): string {
  const withBreaks = html.replace(/<br\s*\/?>/gi, "\u0000");
  return decodeDeep(withBreaks.replace(/<[^>]*>/g, " "))
    .replace(/\r/g, "")
    .replace(/\u00a0/g, " ")
    .split("\u0000")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line !== "" && line.toLowerCase() !== "top")
    .join("\n");
}

function descCodeOf(description: string): string | null {
  const code = /G(\d{6,})/.exec(description) ?? /#(\d{5,})/.exec(description);
  return code?.[1] ?? null;
}

function parseDescription(description: string): readonly NormalizedTicketLeg[] {
  const body = description.replace(/^G\d{6,}\s*/, "");
  if (body === "") return [];
  return parseShortDesc(body).legs.map((leg, index) =>
    normalizeLeg(leg, index + 1),
  );
}

interface CellBuf {
  readonly cls: string;
  text: string;
}

function hasClass(cls: string, name: string): boolean {
  return cls.split(/\s+/).includes(name);
}

export interface HtmlHeader {
  readonly index: number;
  /** `data-language="L-xxx"` when present. */
  readonly key: string | null;
  readonly text: string;
}

/** The captured table's `<th data-language="L-…">` headers, in column order. */
export function htmlHeaderMap(html: string): HtmlHeader[] {
  let result: HtmlHeader[] | null = null;
  let rowHeaders: Array<{ key: string | null; text: string }> = [];
  let inHeader = false;
  let buf = "";
  let curKey: string | null = null;

  new HTMLRewriter()
    .on("script, style, noscript, template", {
      element(element) {
        element.remove();
      },
    })
    .on("tr", {
      element(element) {
        rowHeaders = [];
        if (element.canHaveContent !== false) {
          element.onEndTag(() => {
            if (result === null && rowHeaders.length > 0) {
              result = rowHeaders.map((h, index) => ({
                index,
                key: h.key,
                text: cellText(h.text),
              }));
            }
          });
        }
      },
    })
    .on("th", {
      element(element) {
        curKey = element.getAttribute("data-language");
        buf = "";
        inHeader = true;
        if (element.canHaveContent !== false) {
          element.onEndTag(() => {
            rowHeaders.push({ key: curKey, text: buf });
            inHeader = false;
            buf = "";
            curKey = null;
          });
        }
      },
    })
    .onDocument({
      text(text) {
        if (!text.removed && inHeader) buf += text.text;
      },
    })
    .transform(stripNonContent(html));

  return result ?? [];
}

export interface HtmlFilters {
  readonly vipOnly: boolean;
  readonly betsOver: number | null;
  /** Type checkboxes that are off; empty when the capture has no type controls. */
  readonly hiddenWagerTypes: readonly string[];
}

const TYPE_FILTERS = [
  ["flag-straight", "Straight"],
  ["flag-parlay", "Parlay"],
  ["flag-teaser", "Teaser"],
  ["flag-if-bet", "If-Bet"],
  ["flag-prop", "Prop"],
] as const;

const TYPE_FILTER_FIELDS: ReadonlySet<string> = new Set(
  TYPE_FILTERS.map(([field]) => field),
);

/** Client-side table filters operate after the AJAX response, so the HTML is a subset. */
export function inspectHtmlFilters(html: string): HtmlFilters {
  let vipOnly = false;
  let betsOverRaw: string | undefined;
  let hasTypeControls = false;
  const checkedFields = new Set<string>();

  new HTMLRewriter()
    .on("script, style, noscript, template", {
      element(element) {
        element.remove();
      },
    })
    .on("input", {
      element(element) {
        if (element.getAttribute("data-action") === "vip-active") {
          vipOnly = element.hasAttribute("checked");
        }
        const field = element.getAttribute("data-field");
        if (field === "bets-over") {
          betsOverRaw = element.getAttribute("value") ?? undefined;
        }
        if (field !== null && TYPE_FILTER_FIELDS.has(field)) {
          hasTypeControls = true;
          if (element.hasAttribute("checked")) checkedFields.add(field);
        }
      },
    })
    .transform(stripNonContent(html));

  const betsMatch =
    betsOverRaw === undefined ? null : /(\d+)/.exec(betsOverRaw);
  const hiddenWagerTypes = hasTypeControls
    ? TYPE_FILTERS.filter(([field]) => !checkedFields.has(field)).map(
        ([, label]) => label,
      )
    : [];
  return {
    vipOnly,
    betsOver: betsMatch === null ? null : Number(betsMatch[1]),
    hiddenWagerTypes,
  };
}

/**
 * Parse every `<tr data-wager-number="…">` in the table.
 *
 * HTMLRewriter state machine (house pattern from lib/f402_graded_wager_row.ts):
 * row start captures attrs, `td` starts a cell buffer, descendant elements
 * add a space (mirrors the old regex tag-strip), `<br>` adds the \u0000 leg
 * boundary descriptionText splits on, text chunks append to the open cell,
 * `</td>` closes the cell and `</tr>` finishes the ticket.
 */
export function parseBetTickerHtml(html: string): HtmlBetTicket[] {
  const tickets: HtmlBetTicket[] = [];
  interface RowState {
    wagerNumber: string;
    vip: boolean;
    cells: CellBuf[];
  }
  let current: RowState | null = null;
  let cellIdx = -1;

  const finishRow = () => {
    if (current === null) return;
    const { wagerNumber, vip, cells } = current;
    current = null;
    cellIdx = -1;
    if (wagerNumber === "") return;
    const descCell = cells.find((cell) => hasClass(cell.cls, "col-desc"));
    if (descCell === undefined) return;
    const timeCell = cells.find((cell) => hasClass(cell.cls, "time-col"));

    const typeLabel = cellText(cells[1]?.text ?? "");
    const writer = cellText(cells[6]?.text ?? "");
    const description = descriptionText(descCell.text);
    const ticketStructure = typeLabel === "" ? "Other" : typeLabel;

    const ticket: HtmlBetTicket = {
      wagerNumber,
      source: writer,
      ticketStructure,
      wagerTypeLabel: ticketStructure,
      timeOnly: timeCell === undefined ? null : cellText(timeCell.text) || null,
      descCode: descCodeOf(description),
      stake: null,
      amountSource: "html-display",
      legs: parseDescription(description),
      vip,
      live: /\bLIVE\b|\(live\)/i.test(description),
    };
    setTicketInternal(ticket, {
      customer: cellText(cells[0]?.text ?? ""),
      agent: cellText(cells[2]?.text ?? ""),
    });
    tickets.push(ticket);
  };

  new HTMLRewriter()
    .on("script, style, noscript, template", {
      element(element) {
        element.remove();
      },
    })
    .on("tr[data-wager-number]", {
      element(element) {
        current = {
          wagerNumber: element.getAttribute("data-wager-number") ?? "",
          vip:
            (element.getAttribute("data-vip") ?? "").trim().toLowerCase() ===
            "true",
          cells: [],
        };
        cellIdx = -1;
        if (element.canHaveContent !== false) {
          element.onEndTag(() => finishRow());
        }
      },
    })
    .on("tr[data-wager-number] td", {
      element(element) {
        if (current === null) return;
        current.cells.push({
          cls: element.getAttribute("class") ?? "",
          text: "",
        });
        cellIdx = current.cells.length - 1;
        if (element.canHaveContent !== false) {
          element.onEndTag(() => {
            cellIdx = -1;
          });
        }
      },
    })
    .on("tr[data-wager-number] td *", {
      element() {
        if (current !== null && cellIdx >= 0) {
          current.cells[cellIdx]!.text += " ";
        }
      },
    })
    .on("tr[data-wager-number] br", {
      element() {
        if (current !== null && cellIdx >= 0) {
          current.cells[cellIdx]!.text += "\u0000";
        }
      },
    })
    .onDocument({
      text(text) {
        if (!text.removed && current !== null && cellIdx >= 0) {
          current.cells[cellIdx]!.text += text.text;
        }
      },
    })
    .transform(stripNonContent(html));

  return tickets;
}

/** Read either the HTML table or a JSON `getBetTicker` capture. */
export async function loadCapture(
  path: string,
  options: LoadCaptureOptions = {},
): Promise<LoadedCapture> {
  const text = await Bun.file(path).text();
  const trimmed = text.trimStart();

  if (trimmed.startsWith("<")) {
    return {
      format: "html",
      tickets: parseBetTickerHtml(text),
      provenance: { file: path, source: "html-capture", capturedAt: null },
    };
  }

  let payload: unknown;
  try {
    payload = JSON.parse(trimmed);
  } catch (error) {
    throw new Error(
      `${path}: expected HTML or a JSON getBetTicker capture: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }

  const artifact = readWagerListArtifact(payload);
  const scale = options.currencyScale ?? 1;
  const meta = {
    file: path,
    source: artifact.provenance.source,
    capturedAt: artifact.provenance.observedAt,
  };
  const tickets: LoadedJsonTicket[] = artifact.wagers.map((wager) => {
    const view = normalizeTicket(wager, meta);
    const ticket: LoadedJsonTicket = {
      ...view,
      stake: view.stake * scale,
      toWin: view.toWin * scale,
      volume: view.volume === null ? null : view.volume * scale,
      amountSource: "json",
    };
    const internal = getTicketInternal(view);
    if (internal !== undefined) setTicketInternal(ticket, internal);
    return ticket;
  });

  return { format: "json", tickets, provenance: meta };
}
