// T32 layout diff across locales: boxes of the same elements (matched by a structural tag:nth-of-type path, which text
// does not change) in a target locale against the source locale. Reports only what longer or shorter text alone does not
// explain: an element that newly leaves its parent's box, a new overlap with a sibling, or a flex/grid item that moved to
// another line of its grid (or non-wrapping flex) layout. No pixel diff. Opt-in (extraChecks, id "layout-diff"); the per-page run does nothing, the
// scan captures each locale with captureLayout and compares with compareLayouts once all locales of a page are loaded.
import type { Page } from 'playwright';
import { createFinding, type Finding } from '@l10n/core';
import type { Check, InPageHelpers } from './shared.ts';
import { installHelpers } from './shared.ts';

const DETECTOR = 'checks/layout-diff@1';
const MAX_ELEMENTS = 3000;
/** Sub-pixel and font-hinting noise between locales stays below this. */
const PX = 3;

interface Box { left: number; top: number; right: number; bottom: number }
export interface LayoutBox {
  path: string; sel: string; text: string; box: Box;
  /** Structural path of the parent when the parent is captured too (a block-level container). */
  parent?: string;
  /** Line of this item in its flex/grid parent (0 = first row, or first column in a column flow). */
  line?: number;
}
export interface Layout { url: string; boxes: LayoutBox[]; truncated: boolean }

// Runs in the page. Inline boxes are skipped: a wrapped inline's bounding box covers whole lines and its neighbours.
export function collectLayout(max: number): Omit<Layout, 'url'> {
  const H = (globalThis as any).__l10nChecks as InPageHelpers;
  const paths = new Map<Element, string>();
  const pathOf = (el: Element): string => {
    const known = paths.get(el);
    if (known) return known;
    // DOM-tree path (unique), crossing into a shadow root with '>>'; the container relation below uses the flat tree.
    const r = el.parentNode as ParentNode | null;
    const p = el.parentElement ?? (r instanceof ShadowRoot ? r.host : null);
    const tag = el.tagName.toLowerCase();
    const n = r ? Array.from(r.children).filter((c) => c.tagName === el.tagName).indexOf(el) + 1 : 1;
    const s = `${p && p !== document.documentElement ? `${pathOf(p)}${el.parentElement ? '>' : '>>'}` : ''}${tag}:nth-of-type(${n})`;
    paths.set(el, s);
    return s;
  };
  const boxes: LayoutBox[] = [];
  const byEl = new Map<Element, LayoutBox>();
  let truncated = false;
  // Flat-tree container: a slot (display: contents, never captured) passes its children on to its own container.
  const up = (el: Element) => { let p = H.parent(el); while (p instanceof HTMLSlotElement) p = H.parent(p); return p; };
  for (const el of H.all('*:not(script):not(style):not(noscript):not(template):not(br)', document.body)) {
    if (boxes.length >= max) { truncated = true; break; }
    const s = getComputedStyle(el);
    if (s.display === 'inline' || s.display === 'contents' || !H.analyzable(el) || !el.checkVisibility()) continue;
    const r = el.getBoundingClientRect();
    const b: LayoutBox = { path: pathOf(el), sel: H.sel(el), text: (el.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 60),
      box: { left: r.left + scrollX, top: r.top + scrollY, right: r.right + scrollX, bottom: r.bottom + scrollY } };
    boxes.push(b);
    byEl.set(el, b);
  }
  // After the walk: shadow content is collected after the light DOM, so a slotted element can come before its container.
  const containers = new Set<Element>();
  for (const [e, b] of byEl) {
    const p = up(e), parent = p && byEl.get(p);
    if (parent) { b.parent = parent.path; containers.add(p); }
  }
  // Lines of flex and grid items: a new line starts where an item shares no cross-axis band with the one before it.
  for (const c of containers) {
    const s = getComputedStyle(c);
    if (!/flex|grid/.test(s.display)) continue;
    if (s.display.includes('flex') && s.flexWrap !== 'nowrap') continue; // wrapping is the designed behaviour there
    const column = s.display.includes('flex') ? s.flexDirection.startsWith('column') : s.gridAutoFlow.startsWith('column');
    let line = 0, prev: Box | undefined;
    // Flat-tree children in order: the shadow root's when there is one, slots replaced by their assigned elements.
    for (const item of Array.from((c.shadowRoot ?? c).children).flatMap((e) => e instanceof HTMLSlotElement ? e.assignedElements({ flatten: true }) : [e])) {
      const b = byEl.get(item);
      if (!b || ['absolute', 'fixed'].includes(getComputedStyle(item).position)) continue;
      const [a0, a1, b0, b1] = column ? [b.box.left, b.box.right, prev?.left, prev?.right] : [b.box.top, b.box.bottom, prev?.top, prev?.bottom];
      if (prev && Math.min(a1, b1!) - Math.max(a0, b0!) < Math.min(a1 - a0, b1! - b0!) / 2) line++;
      b.line = line;
      prev = b.box;
    }
  }
  return { boxes, truncated };
}

/** Settle the loaded page (fonts, two frames) and capture its block-level boxes at the current viewport and scroll 0. */
export async function captureLayout(page: Page): Promise<Layout> {
  await installHelpers(page);
  await page.evaluate(async () => { scrollTo(0, 0); await document.fonts.ready; await ((globalThis as any).__l10nChecks as InPageHelpers).waitForLayout(); });
  return { url: page.url(), ...await page.evaluate(collectLayout, MAX_ELEMENTS) };
}

const escape = (c: Box, p: Box) => Math.max(p.left - c.left, c.right - p.right, p.top - c.top, c.bottom - p.bottom);
const overlap = (a: Box, b: Box) => Math.min(Math.min(a.right, b.right) - Math.max(a.left, b.left), Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
const fmt = (b: Box) => `${Math.round(b.left)},${Math.round(b.top)} ${Math.round(b.right - b.left)}x${Math.round(b.bottom - b.top)}`;

/** The target-locale layout against the source-locale layout of the same page. Pure. */
export function compareLayouts(source: Layout, target: Layout, ctx: { application: string; locale: string; sourceLocale: string }): Finding[] {
  const src = new Map(source.boxes.map((b) => [b.path, b]));
  const tgt = new Map(target.boxes.map((b) => [b.path, b]));
  const out: Finding[] = [];
  const add = (t: LayoutBox, s: LayoutBox, subcategory: string, severity: 'major' | 'minor', confidence: number, description: string, expected: string, actual: string, data: object) =>
    out.push(createFinding({ application: ctx.application, locale: ctx.locale, page: target.url, category: 'layout', subcategory, method: 'deterministic', detector: DETECTOR,
      element: t.sel, severity, confidence, description, expected, actual,
      evidence: [{ kind: 'measurement', summary: `${ctx.sourceLocale} box ${fmt(s.box)}, ${ctx.locale} box ${fmt(t.box)}`, data: { path: t.path, sourceBox: s.box, targetBox: t.box, ...data } }] }));

  for (const t of target.boxes) {
    const s = src.get(t.path);
    if (!s) continue;
    // Escape: inside the parent in the source, outside it here.
    const tp = t.parent && tgt.get(t.parent), sp = t.parent && src.get(t.parent);
    if (tp && sp && s.parent === t.parent && escape(s.box, sp.box) < 1 && escape(t.box, tp.box) > PX)
      add(t, s, 'container-escape', 'minor', 0.6, `"${t.text}" leaves its container ${tp.sel} in ${ctx.locale}; in ${ctx.sourceLocale} it fits.`,
        'the element stays inside its container, as in the source locale', `${fmt(t.box)} outside container ${fmt(tp.box)} by ${Math.round(escape(t.box, tp.box))}px`,
        { container: tp.sel, sourceContainerBox: sp.box, targetContainerBox: tp.box });
  }
  // New sibling overlap, reported once per pair on the later sibling.
  const kids = new Map<string, LayoutBox[]>();
  for (const t of target.boxes) if (t.parent) (kids.get(t.parent) ?? kids.set(t.parent, []).get(t.parent)!).push(t);
  for (const sibs of kids.values()) {
    for (let j = 1; j < sibs.length; j++) for (let i = 0; i < j; i++) {
      const a = sibs[i], b = sibs[j], sa = src.get(a.path), sb = src.get(b.path);
      if (!sa || !sb || sa.parent !== a.parent || sb.parent !== b.parent || overlap(sa.box, sb.box) >= 1 || overlap(a.box, b.box) <= PX) continue;
      add(b, sb, 'element-overlap', 'major', 0.6, `"${b.text}" overlaps its sibling "${a.text}" (${a.sel}) in ${ctx.locale}; in ${ctx.sourceLocale} they do not touch.`,
        'siblings do not overlap, as in the source locale', `${fmt(b.box)} overlaps ${fmt(a.box)}`, { other: a.sel, sourceOtherBox: sa.box, targetOtherBox: a.box });
      break;
    }
    // A flex/grid item on another line than in the source: the first one per container (the rest follow it).
    const moved = sibs.find((t) => t.line !== undefined && src.get(t.path)?.parent === t.parent && src.get(t.path)?.line !== undefined && src.get(t.path)!.line !== t.line);
    if (moved) {
      const s = src.get(moved.path)!;
      add(moved, s, 'layout-line-change', 'minor', 0.4, `"${moved.text}" moves from line ${s.line! + 1} to line ${moved.line! + 1} of its flex/grid container in ${ctx.locale}.`,
        `line ${s.line! + 1}, as in ${ctx.sourceLocale}`, `line ${moved.line! + 1}`, { sourceLine: s.line, targetLine: moved.line });
    }
  }
  return out;
}

/** Registered so the id validates and selects the check; the comparison runs in the scan after all locales (see captureLayout). */
export const layoutDiffCheck: Check = { id: 'layout-diff', run: async () => [] };
