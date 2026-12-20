// Phase 4 T24: missing glyphs ("tofu"). Each code point of visible text is drawn on a canvas in its element's computed
// font and compared pixel for pixel with the same font's rendering of U+10FFFD, which no font covers (the .notdef box).
// Equal = no font *in this rendering environment* has the character. Where that .notdef is blank (Liberation Serif on
// Linux), a visible character that draws nothing is missing. Unassigned code points always count: Linux's Unifont draws
// them as hex boxes, which are tofu too. The result is environment-relative, so the check is
// opt-in (extraChecks, id "missing-glyph"), records the OS, browser and font set in the evidence, and hashes the OS into
// the fingerprint so findings from different OSes are never compared. Phase 3 spike: docs/phase3/IMPLEMENTATION_PLAN.md P2.
import { platform, release } from 'node:os';
import type { Frame } from 'playwright';
import type { Check, InPageHelpers } from './shared.ts';
import { finding, installHelpers } from './shared.ts';

const DETECTOR = 'checks/missing-glyph@1';

interface Hit { selector: string; font: string; codePoints: string[]; text: string }
export interface GlyphFacts { hits: Hit[]; fonts: Record<string, string[]>; webFonts: string[]; userAgent: string; blankNotdefFonts: string[]; truncated: boolean }

// Runs in the page.
export async function collectMissingGlyphs(max: { nodes: number; hits: number; budgetMs: number }): Promise<GlyphFacts> {
  await document.fonts.ready;
  const H = (globalThis as any).__l10nChecks as InPageHelpers;
  const SIZE = 32, W = SIZE * 3, Hh = SIZE * 2;
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = Hh;
  const g = canvas.getContext('2d', { willReadFrequently: true })!;
  const draw = (font: string, ch: string) => {
    g.clearRect(0, 0, W, Hh);
    g.font = font;
    g.fillText(ch, SIZE / 2, SIZE * 1.5);
    return new Uint32Array(g.getImageData(0, 0, W, Hh).data.buffer);
  };
  const blank = (px: Uint32Array) => px.every((v) => v === 0);
  const same = (a: Uint32Array, b: Uint32Array) => a.length === b.length && a.every((v, i) => v === b[i]);
  const notdef = new Map<string, Uint32Array | null>(); // null: this font's .notdef is blank
  const verdict = new Map<string, boolean>();
  const missing = (font: string, ch: string) => {
    const k = `${font}|${ch}`;
    if (verdict.has(k)) return verdict.get(k)!;
    if (!notdef.has(font)) { const n = draw(font, '\u{10FFFD}'); notdef.set(font, blank(n) ? null : n); }
    const ref = notdef.get(font)!;
    const px = draw(font, ch);
    const v = UNASSIGNED.test(ch) || (ref ? !blank(px) && same(px, ref) : blank(px));
    verdict.set(k, v);
    return v;
  };
  // Families of a font stack that are installed or loaded: the classic width probe against two generic fallbacks.
  const GENERIC = /^(serif|sans-serif|monospace|cursive|fantasy|system-ui|ui-\w+|emoji|math|fangsong|-apple-system|BlinkMacSystemFont)$/i;
  const fonts: Record<string, string[]> = {};
  const fontSet = (stack: string) => {
    const probe = (f: string) => { g.font = `72px ${f}`; return g.measureText('mmmmmmmmmmlli Ww').width; };
    return stack.split(',').map((s) => s.trim()).filter((f) => GENERIC.test(f.replace(/^["']|["']$/g, '')) || probe(`${f}, monospace`) !== probe('monospace') || probe(`${f}, serif`) !== probe('serif'));
  };

  const SKIP = 'script, style, noscript, template';
  // ASCII is covered by every last-resort font; whitespace, controls and format characters draw nothing.
  // Default-ignorables and U+2800 have blank glyphs by design.
  const IGNORE = /[\x00-\x7e\s\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/u;
  const UNASSIGNED = /\p{Cn}/u;
  const hits = new Map<Element, Hit>();
  const deadline = performance.now() + max.budgetMs;
  const walker = H.textWalker();
  let k = 0, n: Node | null;
  for (n = walker.nextNode(); n && k < max.nodes && hits.size < max.hits && performance.now() < deadline; n = walker.nextNode(), k++) {
    try {
      const text = n.nodeValue ?? '';
      if (!/[^\x00-\x7e\s]/.test(text)) continue;
      const p = n.parentElement ?? H.textParent(n); // text directly in a shadow root: its host
      if (!p || H.closest(H.textParent(n)!, SKIP) || !H.analyzable(p) || !p.checkVisibility()) continue;
      const s = getComputedStyle(H.textParent(n)!); // slotted text takes its font from the slot, not the host
      const font = `${s.fontStyle === 'normal' ? '' : 'italic '}${s.fontWeight} ${SIZE}px ${s.fontFamily}`;
      for (const ch of new Set(text)) {
        if (IGNORE.test(ch) || !missing(font, ch)) continue;
        const hit = hits.get(p) ?? hits.set(p, { selector: H.sel(p), font: s.fontFamily, codePoints: [], text: '' }).get(p)!;
        const cp = `U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`;
        if (!hit.codePoints.includes(cp)) hit.codePoints.push(cp);
        if (!hit.text) hit.text = text.trim().replace(/\s+/g, ' ').slice(0, 120);
        fonts[s.fontFamily] ??= fontSet(s.fontFamily);
      }
    } catch { /* hostile or detached node: skip */ }
  }
  return {
    hits: [...hits.values()], fonts, userAgent: navigator.userAgent, truncated: !!n,
    webFonts: [...document.fonts].slice(0, 50).map((f) => `${f.family} ${f.style} ${f.weight} (${f.status})`),
    blankNotdefFonts: [...notdef].filter(([, v]) => v === null).map(([f]) => f),
  };
}

export const missingGlyphCheck: Check = {
  id: 'missing-glyph',
  async run(page, ctx) {
    await installHelpers(page);
    const facts = await page.evaluate(collectMissingGlyphs, { nodes: 20_000, hits: 100, budgetMs: 3000 });
    const env = { os: `${platform()} ${release()}`, browser: ('context' in page ? page : (page as unknown as Frame).page()).context().browser()?.version() ?? 'unknown', userAgent: facts.userAgent, webFonts: facts.webFonts, blankNotdefFonts: facts.blankNotdefFonts, truncated: facts.truncated };
    return facts.hits.filter((h) => typeof h?.selector === 'string' && Array.isArray(h.codePoints)).map((h) => finding(page, ctx, {
      category: 'visual', subcategory: 'missing-glyph', method: 'deterministic', detector: DETECTOR, element: h.selector,
      fingerprintKey: platform(), // never compare across OSes: font sets differ
      severity: 'minor', confidence: 0.6,
      description: `${h.selector} shows ${h.codePoints.length} character(s) no font in this environment (${env.os}) can draw: ${h.codePoints.slice(0, 5).join(', ')}${h.codePoints.length > 5 ? ', …' : ''}. They render as the missing-glyph box.`,
      expected: 'every character drawn by a font', actual: h.codePoints.slice(0, 10).join(' '),
      evidence: [{ kind: 'measurement', summary: `font-family ${h.font} (installed or loaded: ${(facts.fonts[h.font] ?? []).join(', ') || 'none'}); ${env.os}, Chromium ${env.browser}`,
        data: { selector: h.selector, codePoints: h.codePoints.slice(0, 50), text: h.text, fontFamily: h.font, fontSet: facts.fonts[h.font] ?? [], environment: env } }],
    }));
  },
};
