/** Letters and digits only (plus $ and %), lowercased, no spaces: ignores quotes, dashes, spacing. */
export function squash(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}$%]+/gu, "");
}

/**
 * Finds which text items of a PDF page contain a quoted passage.
 * Returns the indexes of the items to highlight, or [] if the quote is not found.
 * Falls back to the quote's first piece (before an ellipsis), then its opening words.
 */
export function findQuoteItems(items: string[], quote: string): number[] {
  let haystack = "";
  const spans: { index: number; start: number; end: number }[] = [];
  items.forEach((text, index) => {
    const s = squash(text);
    if (!s) return;
    spans.push({ index, start: haystack.length, end: haystack.length + s.length });
    haystack += s;
  });

  const firstPiece = quote.split(/\.{3}|…/).find((p) => squash(p)) ?? quote;
  const words = quote.split(/\s+/);
  const candidates = [
    squash(quote),
    squash(firstPiece),
    squash(words.slice(0, 8).join(" ")),
    squash(words.slice(0, 4).join(" ")),
  ].filter((c) => c.length >= 8);

  for (const needle of candidates) {
    const at = haystack.indexOf(needle);
    if (at === -1) continue;
    const to = at + needle.length;
    return spans.filter((s) => s.start < to && s.end > at).map((s) => s.index);
  }
  return [];
}
