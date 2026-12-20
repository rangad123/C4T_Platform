// Phase 11 T51: mojibake on the rendered page. UTF-8 text decoded as Windows-1252 or Latin-1 shows up as runs such as "Ã©"
// (é), "â€™" (’) or "ÐŸÑ€Ð¸" (При). A run is reported only when its Windows-1252/Latin-1 bytes decode as valid UTF-8 (fatal), so
// correct text with accented letters (Área, São, Ñandú) is not. Opt-in (extraChecks, id "mojibake").
// Phase 12 T55: every UTF-8 lead byte (emoji, Greek, Hebrew, CJK, Persian), with a guard on lone sequences.
import type { Check, InPageHelpers } from './shared.ts';
import { finding, installHelpers } from './shared.ts';

const DETECTOR = 'checks/mojibake@1';

// Character → byte under Windows-1252, plus Latin-1 for the C1 range (the bytes Windows-1252 leaves undefined).
const BYTE = new Map<string, number>();
const cp1252 = new TextDecoder('windows-1252');
for (let b = 0x80; b <= 0xff; b++) { BYTE.set(String.fromCharCode(b), b); BYTE.set(cp1252.decode(new Uint8Array([b])), b); }
const cls = (lo: number, hi: number) => `[${[...BYTE].filter(([, b]) => b >= lo && b <= hi).map(([c]) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join('')}]`;
const C = cls(0x80, 0xbf); // UTF-8 continuation bytes as they appear after the wrong decode
/** A run is one or more UTF-8 sequences as they look after the wrong decode: any lead byte (C2–F4) followed by the continuation bytes it implies (1, 2 or 3). */
export const MOJIBAKE_CANDIDATE = new RegExp(`(?:${cls(0xc2, 0xdf)}${C}|${cls(0xe0, 0xef)}${C}{2}|${cls(0xf0, 0xf4)}${C}{3})+`, 'gu');

const utf8 = new TextDecoder('utf-8', { fatal: true });
type Run = { run: string; fixed: string };
// T91: only a lone non-Latin letter is held (Î» → λ, ×© → ש); correct Latin-1 shapes (CAFÉ… → Ʌ, Fuß“ → NKo ߓ, Ø NBSP) never are.
// T116: Thaana (lead Þ) too: Þ ends no real word before punctuation. Syriac (Ü, Ý: „MENÜ“, DOBRÝ…) and NKo (ß) stay out.
const HOLD = /^[\p{Script=Greek}\p{Script=Cyrillic}\p{Script=Armenian}\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Thaana}]$/u;
// T122: a lone CJK letter is held apart and reported only beside a proven CJK run; never at a word end (café’” → caf钔, aquí…” → aqu핔)
// nor from a lone è/é, which are whole Italian/Portuguese words („è…»“ → 腻), unless the page's locale is CJK (T133).
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
function scan(text: string, cjkLocale = false): { out: Run[]; held: Run[]; cjk: Run[] } {
  const out: Run[] = [], held: Run[] = [], cjk: Run[] = [];
  const hold = (r: Run, at: number) => { if (CJK.test(r.fixed) && !/\p{L}/u.test(text[at - 1] ?? '') && (cjkLocale || !'èé'.includes(r.run[0]))) cjk.push(r); };
  for (const m of text.matchAll(MOJIBAKE_CANDIDATE)) {
    const run = m[0];
    let fixed: string;
    try { fixed = utf8.decode(new Uint8Array([...run].map((c) => BYTE.get(c)!))); } catch { continue; }
    if (fixed === run || /\p{Cc}/u.test(fixed)) continue;
    // A lone sequence is often correct text: an accented capital or ß before punctuation (CAFÉ…, Fuß“), or a letter before NBSP (Ø\u00a0, é\u00a0»).
    // Accept a lone sequence only with the usual Latin/Cyrillic/Arabic 2-byte leads, and with NBSP only after Â Ã Ð Ñ (NBSP, à, Р).
    const lone = [...fixed].length === 1;
    // T116: a lone 3- or 4-byte sequence of a letter and only punctuation is an accented word end before closing marks (café’”, aquí…”, amanhã…»).
    if (lone && run.length > 2 && /^.\p{P}+$/u.test(run)) { hold({ run, fixed }, m.index); continue; }
    // T83/T91: a guarded lone letter is held, and reported only when the page also has a proven run.
    if (lone && ((run.length === 2 && !'ÂÃÐÑØÙ'.includes(run[0])) || (run.includes('\u00a0') && !'ÂÃÐÑ'.includes(run[0])))) {
      if (!run.includes('\u00a0') && HOLD.test(fixed) && /\p{L}/u.test(fixed)) held.push({ run, fixed });
      else hold({ run, fixed }, m.index);
      continue;
    }
    out.push({ run, fixed });
  }
  return { out, held, cjk };
}
const hasCjk = (runs: Run[]) => runs.some((r) => CJK.test(r.fixed));
/** Mojibake runs in `text`, each with the text it was meant to be; held lone letters follow when `text` has a proven run (CJK ones a proven CJK run). Pure; runs in Node. */
export function findMojibake(text: string, cjkLocale = false): Run[] {
  const { out, held, cjk } = scan(text, cjkLocale);
  return out.length ? out.concat(held, hasCjk(out) ? cjk : []) : out;
}

// Runs in the page: visible text (per element) and the four user-facing attributes that match the candidate pattern.
function collect(a: { re: string; items: number; nodes: number }): { selector: string; source: string; text: string }[] {
  const H = (globalThis as any).__l10nChecks as InPageHelpers;
  const SKIP = 'code, pre, kbd, samp, script, style, noscript, template, textarea, select, [translate="no" i], [aria-hidden="true"]';
  const re = new RegExp(a.re, 'u');
  const hits: [Element, string, string][] = [];
  const byEl = new Map<Element, string>();
  const walker = H.textWalker();
  for (let n = walker.nextNode(), k = 0; n && k < a.nodes; n = walker.nextNode(), k++) {
    const p = n.parentElement ?? H.textParent(n); // text directly in a shadow root: its host
    if (p && re.test(n.nodeValue ?? '') && !H.closest(H.textParent(n)!, SKIP)) byEl.set(p, `${byEl.get(p) ?? ''} ${n.nodeValue}`);
  }
  for (const [el, t] of byEl) hits.push([el, 'text', t]);
  for (const attr of ['aria-label', 'alt', 'placeholder', 'title'])
    for (const el of H.all(`[${attr}]`)) { const v = el.getAttribute(attr) ?? ''; if (re.test(v) && !H.closest(el, SKIP)) hits.push([el, attr, v]); }
  const out: { selector: string; source: string; text: string }[] = [];
  for (const [el, source, text] of hits) {
    if (out.length >= a.items) break;
    try { if (H.analyzable(el) && el.checkVisibility()) out.push({ selector: H.sel(el), source, text: text.replace(/[ \t\n\f\r]+/g, ' ').replace(/^ | $/g, '').slice(0, 300) /* HTML whitespace only, not trim() (T141): NBSP is a UTF-8 continuation byte (Ã + NBSP is à) */ }); } catch { /* detached: skip */ }
  }
  return out;
}

export const mojibakeCheck: Check = {
  id: 'mojibake',
  async run(page, ctx) {
    await installHelpers(page);
    const items = await page.evaluate(collect, { re: MOJIBAKE_CANDIDATE.source, items: 300, nodes: 20_000 });
    const valid = items.filter((it) => typeof it?.selector === 'string' && typeof it.text === 'string' && typeof it.source === 'string');
    const cjkLocale = /^(zh|ja|ko)\b/i.test(ctx.expectedLocale ?? ctx.locale);
    const scans = valid.map((it) => scan(it.text, cjkLocale));
    const proven = scans.some((s) => s.out.length); // T91: one proven run anywhere on the page releases every held lone letter
    const provenCjk = scans.some((s) => hasCjk(s.out)); // T122: and one proven CJK run every held lone CJK letter
    return valid.flatMap((it, i) => {
      const { out, held, cjk } = scans[i];
      const runs = (out.length || proven ? out.concat(held) : []).concat(provenCjk ? cjk : []);
      if (!runs.length) return [];
      const fixed = runs.reduce((t, r) => t.replace(r.run, r.fixed), it.text);
      const where = it.source === 'text' ? 'Text' : `${it.source}`;
      return [finding(page, ctx, {
        category: 'encoding', subcategory: 'mojibake', method: 'deterministic', detector: DETECTOR, element: it.selector,
        fingerprintKey: `${it.source}: ${runs[0].run}`, severity: 'major', confidence: 0.9,
        description: `${where} "${it.text}" is mis-encoded: ${runs.map((r) => `"${r.run}" is UTF-8 read as Windows-1252/Latin-1 for "${r.fixed}"`).join(', ')}.`,
        expected: fixed, actual: it.text,
        evidence: [{ kind: 'dom', summary: `${it.selector} ${it.source}: ${JSON.stringify(it.text)}`, data: { selector: it.selector, source: it.source, text: it.text, runs } }],
      })];
    });
  },
};
