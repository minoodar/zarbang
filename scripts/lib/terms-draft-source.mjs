// Reads the bilingual Terms text out of the shipped draft document so the owner's existing wording can be loaded
// into the editable draft rows without being retyped. worker/_public/terms/index.html is the only place the full
// Persian and English text exists; the panel edits site_settings rows and /terms/ renders an immutable published
// version, so nothing connects the two today. This module is the connector, and it is a pure reader: it changes no
// file and writes nothing.
//
// Fidelity rules, in order of importance:
//   * Every kept block is copied verbatim. The only edits are removing the <span> wrappers around the
//     "pending owner confirmation" markers and collapsing runs of whitespace, so a marker's wording stays in the
//     sentence as a visible open decision instead of silently disappearing.
//   * The two classed blocks in each panel are skipped, not rewritten: panel-note and panel-foot talk about the
//     draft file itself, which is not Terms text. Their content is reported so the caller can show what was left out.
//   * An <h2> becomes a "# " line because termsBodyHtml is the only thing that turns stored text into markup, and a
//     leading hash is how it knows a line is a heading.
//   * Any residual angle bracket means the extractor met a tag it does not understand, and the text would then be
//     rejected by validateTermsDraftText as markup. That is reported as an error rather than cleaned up, because
//     quietly stripping markup from legal copy is exactly what this layer must never do.

const PANELS = Object.freeze({ fa: 'panel-fa', en: 'panel-en' });
const BLOCK = /<(h2|p)((?:\s+[a-zA-Z-]+="[^"]*")*)\s*>([\s\S]*?)<\/\1>/g;
const CLASS_ATTR = /class="([^"]*)"/;

function toLine(tag, inner) {
  const text = inner
    .replace(/<\/?span[^>]*>/gi, '')
    // The shipped file writes apostrophes and quotation marks as entities. Stored text is escaped again at render,
    // so an entity left in the draft would reach a reader as "&#39;" — decoding is what keeps the wording identical.
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
  return { text, heading: tag === 'h2' };
}

/** Extracts one language panel. Returns the draft text plus the blocks that were skipped and why. */
export function extractTermsPanel(html, language) {
  if (!Object.prototype.hasOwnProperty.call(PANELS, language)) throw new Error('Unknown terms panel: ' + language);
  const region = new RegExp('<section[^>]*id="' + PANELS[language] + '"[^>]*>([\\s\\S]*?)</section>').exec(html);
  if (!region) throw new Error('Terms panel not found in the shipped document: ' + PANELS[language]);
  const lines = [];
  const skipped = [];
  for (const match of region[1].matchAll(BLOCK)) {
    const cls = CLASS_ATTR.exec(match[2] || '');
    const { text, heading } = toLine(match[1], match[3]);
    if (!text) continue;
    if (cls) {
      skipped.push({ class: cls[1], text });
      continue;
    }
    lines.push((heading ? '# ' : '') + text);
  }
  const value = lines.join('\n');
  return {
    language,
    value,
    codePoints: Array.from(value).length,
    headings: lines.filter((line) => line.startsWith('# ')).length,
    // Counted on the source, not the text: the marker span is what states that a clause holds no committed value,
    // and it survives extraction as an ordinary sentence, so a text search would under-report a reworded clause.
    pending: (region[1].match(/<span class="pending">/g) || []).length,
    skipped,
    markup: value.match(/[<>]/g) || []
  };
}

/** Both panels of the shipped document, in the shape saveTermsDraft and publishTermsDraft expect. */
export function extractTermsDraft(html) {
  const panels = Object.fromEntries(Object.keys(PANELS).map((language) => [language, extractTermsPanel(html, language)]));
  return { fa: panels.fa, en: panels.en, pending: panels.fa.pending + panels.en.pending };
}

/** The number of distinct undecided clauses: each is written once in Persian and once in English. */
export function countPendingSpans(html) {
  return (html.match(/<span class="pending">/g) || []).length;
}
