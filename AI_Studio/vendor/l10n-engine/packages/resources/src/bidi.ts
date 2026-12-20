// Phase 4 T29: bidi isolation review candidates for RTL-locale resource strings (resource/bidi-isolation, opt-in).
// Deliberately narrow (review tier only): it flags URLs/e-mails, and a text placeholder that touches a number or another
// text placeholder across only spaces/punctuation, when not wrapped in FSI/LRI/RLI…PDI or <bdi>. An LTR value there merges
// with the neighbour into one LTR run and the visual order flips (UAX #9). A lone placeholder or number between RTL words is
// not flagged: the algorithm already orders it correctly.
// MF2 (the other half of T29) is not validated: no supported ResourceFormat (json, arb, po, xliff, yaml, csv) carries
// MessageFormat 2 syntax, so the `messageformat` dependency is not added (IMPLEMENTATION_PLAN T29: "only when needed").
// shortcut: Arabic number ranges ("10-20" reorders as AN) are not flagged; add if review data shows them.
import { TOKEN_RE } from './placeholders.ts';

const RTL_SCRIPTS = new Set(['Arab', 'Hebr', 'Syrc', 'Thaa', 'Nkoo', 'Adlm', 'Rohg', 'Mand', 'Samr']);
/** Same rule as checks/shared.ts isRtlLocale (resources does not depend on @l10n/checks). */
export function isRtlLocale(locale: string): boolean {
  try { return RTL_SCRIPTS.has(new Intl.Locale(locale).maximize().script ?? ''); } catch { return false; }
}

const RTL_TEXT = /[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Adlam}\p{Script=Hanifi_Rohingya}\p{Script=Mandaic}\p{Script=Samaritan}]/u;
const ISOLATED = /[⁦-⁨][^⁩]*(?:⁩|$)|<bdi\b[^>]*>[\s\S]*?<\/bdi>/gi;
const URL_RE = /(?:https?:\/\/|www\.)[^\s<>"'{}]+|[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
/** Numbers: digits, ICU `#`, ICU number arguments. */
const NUMBER_RE = /^(?:\d+|#|\{\s*[\w.]+\s*,\s*number\b[^{}]*\}|%[\d$.l]*[dfiu])$/;
const ITEM_RE = new RegExp(`${TOKEN_RE.source}|\\{\\s*[\\w.]+\\s*,\\s*number\\b[^{}]*\\}|\\d+|#`, 'g');
/** Only spaces, punctuation and symbols: no letters and no LRM/RLM/ALM (which already fix the order). */
const NEUTRAL_GAP = /^[\s\p{P}\p{S}]*$/u;

/** Why an RTL message's unisolated content may reorder; [] when nothing is found. */
export function bidiIssues(value: string): string[] {
  if (!RTL_TEXT.test(value)) return [];
  const blank = (m: string) => ' '.repeat(m.length); // keeps offsets
  let text = value.replace(ISOLATED, blank); // isolated spans are opaque
  const out = [...text.matchAll(URL_RE)].map((m) => `unisolated URL or e-mail "${m[0]}"`);
  text = text.replace(URL_RE, blank);
  const items: { tok: string; start: number; end: number; num: boolean }[] = [];
  for (const m of text.matchAll(ITEM_RE)) {
    if (m[1] || m[2] || m[0] === '%%') continue; // markup and entities are not values
    items.push({ tok: m[0], start: m.index, end: m.index + m[0].length, num: NUMBER_RE.test(m[0]) });
  }
  for (let i = 1; i < items.length; i++) {
    const [a, b] = [items[i - 1], items[i]];
    if ((a.num && b.num) || !NEUTRAL_GAP.test(text.slice(a.end, b.start))) continue;
    out.push(`unisolated placeholder next to ${a.num || b.num ? 'a number' : 'another placeholder'}: "${value.slice(a.start, b.end)}"`);
  }
  return out;
}
