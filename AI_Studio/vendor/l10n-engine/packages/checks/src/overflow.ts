// Adapted from CodingRasi/LocalePass@fd4b1d9f7a9164fd96ad716f6a94e2237fdd31c6:packages/cli/src/index.ts (scanSinglePage page.evaluate overflow block) (MIT, © 2026 Fisy). Modified: only the overflow/clipping logic kept; reports on the innermost text owner (direct text nodes) instead of every ancestor; added clipping by an overflow:hidden/clip ancestor (text box measured with Range), -webkit-line-clamp and a hidden-without-ellipsis branch; unique selectors via @medv/finder; noisy-container and expansion-ratio heuristics dropped; results map to findings.
import type { InPageHelpers, Check } from './shared.ts';
import { finding, installHelpers } from './shared.ts';

const DETECTOR = 'checks/overflow@1';
const OVERFLOW_PX = 2; // LocalePass default threshold

export type OverflowKind = 'text-overflow' | 'text-clipped' | 'ellipsis-truncation' | 'line-clamp-truncation' | 'clipped-by-ancestor';
interface OverflowFact {
  kind: OverflowKind; selector: string; text: string; fullTextIn: 'title' | 'aria-label' | 'aria-describedby' | null; clipper?: string;
  scrollWidth: number; clientWidth: number; scrollHeight: number; clientHeight: number;
  overflowX: string; overflowY: string; textOverflow: string; lineClamp: string;
  textRect: { left: number; right: number; top: number; bottom: number }; clipRect?: { left: number; right: number; top: number; bottom: number };
}

// Runs in the page.
function collectOverflow(px: number): OverflowFact[] {
  const H = (globalThis as any).__l10nChecks as InPageHelpers;
  const clips = (v: string) => v === 'hidden' || v === 'clip';
  const scrolls = (v: string) => v === 'auto' || v === 'scroll';
  const out: OverflowFact[] = [], counts = new Map<Node, Map<string, number>>();
  for (const el of H.all('*:not(script):not(style):not(noscript):not(template)', document.body) as HTMLElement[]) {
    if (!H.hasDirectText(el) || !H.analyzable(el)) continue;
    const s = getComputedStyle(el);
    if (scrolls(s.overflowX) || scrolls(s.overflowY)) continue; // user can scroll to the text
    const text = (el.textContent ?? '').trim().replace(/\s+/g, ' ');
    const dx = el.scrollWidth - el.clientWidth, dy = el.scrollHeight - el.clientHeight;
    const lineClamp = s.getPropertyValue('-webkit-line-clamp') || 'none';

    // Painted extent of this element's own text.
    let tr = { left: Infinity, right: -Infinity, top: Infinity, bottom: -Infinity };
    for (const n of Array.from(el.childNodes)) {
      if (n.nodeType !== Node.TEXT_NODE || !n.textContent?.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      const r = range.getBoundingClientRect();
      tr = { left: Math.min(tr.left, r.left), right: Math.max(tr.right, r.right), top: Math.min(tr.top, r.top), bottom: Math.max(tr.bottom, r.bottom) };
    }
    // E11: built only for an element that is reported: sel() costs O(DOM) per query, which took minutes on a page with thousands
    // of text elements. Nothing changes the DOM meanwhile, so the candidate counts are shared (T119).
    const fact = () => ({
      selector: H.sel(el, counts), text: text.slice(0, 200),
      fullTextIn: H.fullTextSource(el, text),
      scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight,
      overflowX: s.overflowX, overflowY: s.overflowY, textOverflow: s.textOverflow, lineClamp, textRect: tr,
    });

    if ((clips(s.overflowX) || clips(s.overflowY)) && (dx > px || dy > px)) {
      const kind: OverflowKind = lineClamp !== 'none' && dy > px ? 'line-clamp-truncation'
        : s.textOverflow === 'ellipsis' && dx > px ? 'ellipsis-truncation' : 'text-clipped';
      out.push({ kind, ...fact() });
      continue;
    }
    // Nearest ancestor that clips; stop at a scroll container since its content stays reachable.
    let clipped = false;
    for (let a = H.parent(el); a && a !== document.documentElement; a = H.parent(a)) {
      const as = getComputedStyle(a);
      if (scrolls(as.overflowX) || scrolls(as.overflowY)) break;
      const cx = clips(as.overflowX), cy = clips(as.overflowY);
      if (!cx && !cy) continue;
      const r = a.getBoundingClientRect();
      const box = { left: r.left + a.clientLeft, top: r.top + a.clientTop, right: r.left + a.clientLeft + a.clientWidth, bottom: r.top + a.clientTop + a.clientHeight };
      if ((cx && (tr.left < box.left - px || tr.right > box.right + px)) || (cy && (tr.top < box.top - px || tr.bottom > box.bottom + px))) {
        out.push({ kind: 'clipped-by-ancestor', ...fact(), clipper: H.sel(a, counts), clipRect: box });
        clipped = true;
      }
      break;
    }
    if (!clipped && (dx > px || dy > px)) out.push({ kind: 'text-overflow', ...fact() });
  }
  return out;
}

const DESCRIPTIONS: Record<OverflowKind, string> = {
  'text-overflow': 'Text spills out of its box.',
  'text-clipped': 'Text is cut off by overflow: hidden with no truncation indicator.',
  'ellipsis-truncation': 'Text is truncated with an ellipsis (text-overflow: ellipsis).',
  'line-clamp-truncation': 'Text is truncated by -webkit-line-clamp.',
  'clipped-by-ancestor': 'Text extends past an ancestor with overflow: hidden and is cut off.',
};

/**
 * Truncation with an indicator is often deliberate, so it ranks below silent clipping. With the full text in the tooltip
 * (nearest [title]) nothing is lost for pointer or assistive-technology users: intentional accessible truncation, no finding (null).
 * Full text only in aria-label/aria-describedby reaches AT users but not sighted ones: info.
 */
export function overflowSeverity(kind: OverflowKind, fullTextIn: OverflowFact['fullTextIn']) {
  if (kind === 'ellipsis-truncation' || kind === 'line-clamp-truncation') return fullTextIn === 'title' ? null : fullTextIn ? 'info' : 'minor';
  return 'major';
}

export const overflowCheck: Check = {
  id: 'overflow',
  async run(page, ctx) {
    await installHelpers(page);
    const facts = await page.evaluate(collectOverflow, OVERFLOW_PX);
    return facts.filter((f) => overflowSeverity(f.kind, f.fullTextIn)).map((f) => finding(page, ctx, {
      category: 'layout', subcategory: f.kind, method: 'deterministic', detector: DETECTOR, element: f.selector,
      severity: overflowSeverity(f.kind, f.fullTextIn)!, confidence: 0.9,
      description: `${DESCRIPTIONS[f.kind]} "${f.text.slice(0, 60)}"`,
      expected: 'all text visible inside its container',
      actual: f.kind === 'clipped-by-ancestor'
        ? `text box ${Math.round(f.textRect.left)}..${Math.round(f.textRect.right)} x ${Math.round(f.textRect.top)}..${Math.round(f.textRect.bottom)} exceeds ${f.clipper} clip box ${Math.round(f.clipRect!.left)}..${Math.round(f.clipRect!.right)} x ${Math.round(f.clipRect!.top)}..${Math.round(f.clipRect!.bottom)}`
        : `scrollWidth ${f.scrollWidth} vs clientWidth ${f.clientWidth}, scrollHeight ${f.scrollHeight} vs clientHeight ${f.clientHeight}`,
      evidence: [{ kind: 'measurement', summary: `overflow-x=${f.overflowX} overflow-y=${f.overflowY} text-overflow=${f.textOverflow} line-clamp=${f.lineClamp}; full text in ${f.fullTextIn ?? 'no accessible source'}`, data: f }],
    }));
  },
};

interface ScrollFacts {
  scrollWidth: number; clientWidth: number; direction: string;
  offenders: { selector: string; text: string; left: number; right: number; overhang: number }[];
}

// Runs in the page. Content wider than the viewport forces horizontal scrolling: at a phone width it is effectively missing.
function collectHorizontalScroll(px: number): ScrollFacts | null {
  const H = (globalThis as any).__l10nChecks as InPageHelpers;
  const root = document.scrollingElement ?? document.documentElement;
  const vs = getComputedStyle(document.documentElement), bs = getComputedStyle(document.body);
  const viewportOverflow = vs.overflowX !== 'visible' ? vs.overflowX : bs.overflowX; // body's overflow propagates to the viewport
  if (root.scrollWidth <= root.clientWidth + px || ['hidden', 'clip'].includes(viewportOverflow)) return null;
  const rtl = vs.direction === 'rtl';
  const width = root.clientWidth;
  const overhang = (r: DOMRect) => rtl ? -(r.left + scrollX) : r.right + scrollX - width; // only the side that scrolls
  const visible = (el: Element) => { const s = getComputedStyle(el); const r = el.getBoundingClientRect();
    return s.display !== 'none' && s.visibility !== 'hidden' && s.position !== 'fixed' && r.width > 0 && r.height > 0; };
  // Below a box that clips or scrolls horizontally, content cannot widen the page.
  const contained = (el: Element) => { for (let a = H.parent(el); a && a !== document.body && a !== document.documentElement; a = H.parent(a)) if (getComputedStyle(a).overflowX !== 'visible') return true; return false; };
  const offenders: ScrollFacts['offenders'] = [];
  for (const el of H.all('*:not(script):not(style):not(noscript):not(template)', document.body)) {
    if (overhang(el.getBoundingClientRect()) <= px || !visible(el) || contained(el)) continue;
    const p = H.parent(el);
    if (p && p !== document.body && overhang(p.getBoundingClientRect()) > px) continue; // report the outermost offender
    const r = el.getBoundingClientRect();
    offenders.push({ selector: H.sel(el), text: (el.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 80), left: r.left + scrollX, right: r.right + scrollX, overhang: overhang(r) });
  }
  offenders.sort((a, b) => b.overhang - a.overhang);
  return { scrollWidth: root.scrollWidth, clientWidth: width, direction: vs.direction, offenders: offenders.slice(0, 5) };
}

/** Opt-in (extraChecks): the page scrolls horizontally, so content sits outside the visible width. One finding per page. */
export const horizontalScrollCheck: Check = {
  id: 'horizontal-scroll',
  async run(page, ctx) {
    await installHelpers(page);
    const f = await page.evaluate(collectHorizontalScroll, OVERFLOW_PX);
    if (!f) return [];
    const names = f.offenders.map((o) => `${o.selector} (+${Math.round(o.overhang)}px)`).join(', ') || 'no single element';
    return [finding(page, ctx, {
      category: 'layout', subcategory: 'content-outside-viewport', method: 'deterministic', detector: 'checks/horizontal-scroll@1', element: 'html',
      severity: 'major', confidence: 0.8,
      description: `Page is wider than the viewport by ${f.scrollWidth - f.clientWidth}px; content is pushed out of view: ${names}.`,
      expected: `page fits the ${f.clientWidth}px viewport width`, actual: `scrollWidth ${f.scrollWidth} vs clientWidth ${f.clientWidth}`,
      evidence: [{ kind: 'measurement', summary: `direction=${f.direction}; widest offenders: ${names}`, data: f }],
    })];
  },
};
