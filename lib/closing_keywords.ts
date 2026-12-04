/**
 * GitHub's auto-close parser pairs a closing keyword with an issue reference
 * even inside backticks, fenced code, and a negated sentence. This scanner
 * finds that pair. It does not decide whether the close was intentional.
 */

export interface ClosingKeywordHit {
  readonly keyword: string;
  readonly reference: string;
  readonly index: number;
  readonly line: number;
}

const KEYWORD_RE = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b/gi;
const REFERENCE_RE =
  /#\d+\b|\bGH-\d+\b|https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/issues\/\d+/i;

/** Characters after the keyword that still count as "followed by". */
const WINDOW = 120;

export class ClosingKeywords {
  static find(text: string): ClosingKeywordHit[] {
    const hits: ClosingKeywordHit[] = [];
    const keywordRe = new RegExp(KEYWORD_RE.source, KEYWORD_RE.flags);
    let match = keywordRe.exec(text);
    while (match !== null) {
      const keyword = match[0] ?? "";
      const after = match.index + keyword.length;
      const paragraphBreak = text.indexOf("\n\n", after);
      const windowEnd = Math.min(
        text.length,
        after + WINDOW,
        paragraphBreak === -1 ? text.length : paragraphBreak,
      );
      const reference = REFERENCE_RE.exec(text.slice(after, windowEnd));
      if (reference !== null) {
        hits.push({
          keyword,
          reference: reference[0],
          index: match.index,
          line: text.slice(0, match.index).split("\n").length,
        });
      }
      match = keywordRe.exec(text);
    }
    return hits;
  }

  static format(label: string, hits: readonly ClosingKeywordHit[]): string {
    return hits
      .map(
        (hit) =>
          `${label}:${hit.line}: ${JSON.stringify(hit.keyword)} followed by ${hit.reference}`,
      )
      .join("\n");
  }
}
