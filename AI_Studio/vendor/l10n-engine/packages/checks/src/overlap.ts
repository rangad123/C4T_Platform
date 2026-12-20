// Element overlap: painted text lines (Range.getClientRects, correct for bidi, CJK and vertical-rl) and form controls that
// collide with each other. Legitimate overlap (overlays, stacking, decoration, floating labels) is excluded and counted.
import type { InPageHelpers, Check } from './shared.ts';
import { finding, installHelpers } from './shared.ts';

const DETECTOR = 'checks/overlap@1';
const MAX_CANDIDATES = 1500;

interface Box { left: number; top: number; right: number; bottom: number }
interface OverlapHit {
  selector: string; text: string; other: string; otherText: string; absolute: boolean;
  rect: Box; otherRect: Box; intersection: Box;
}
export interface OverlapFacts { hits: OverlapHit[]; candidates: number; truncated: boolean; excluded: Record<string, number> }

// Runs in the page.
export function collectOverlap(max: number): OverlapFacts {
  const H = (globalThis as any).__l10nChecks as InPageHelpers;
  const CONTROLS = 'input:not([type=hidden]),select,textarea,button';
  const style = new Map<Element, CSSStyleDeclaration>();
  const cs = (el: Element) => style.get(el) ?? style.set(el, getComputedStyle(el)).get(el)!;
  const text = (el: Element) => ((el as HTMLInputElement).value || el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 80);
  const intersect = (a: Box, b: Box): Box => ({ left: Math.max(a.left, b.left), top: Math.max(a.top, b.top), right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) });
  const w = (b: Box) => b.right - b.left, h = (b: Box) => b.bottom - b.top;

  // Visible part of a rect: clipped by every non-visible-overflow box from the owner up.
  const clipOf = (el: Element): Box => {
    let c: Box = { left: -Infinity, top: -Infinity, right: Infinity, bottom: Infinity };
    for (let a: Element | null = el; a && a !== document.documentElement; a = H.parent(a)) {
      const s = cs(a);
      if (s.position === 'fixed') break; // a fixed box escapes ancestor clipping
      const cx = s.overflowX !== 'visible', cy = s.overflowY !== 'visible';
      if (!cx && !cy) continue;
      const r = a.getBoundingClientRect();
      const p = { left: r.left + a.clientLeft, top: r.top + a.clientTop, right: r.left + a.clientLeft + a.clientWidth, bottom: r.top + a.clientTop + a.clientHeight };
      c = intersect(c, { left: cx ? p.left : -Infinity, right: cx ? p.right : Infinity, top: cy ? p.top : -Infinity, bottom: cy ? p.bottom : Infinity });
    }
    return c;
  };

  const cands: { owner: Element; box: Box; vertical: boolean }[] = [];
  let truncated = false;
  const add = (owner: Element, rects: DOMRect[] | DOMRectList, clip: Box) => {
    for (const r of Array.from(rects)) {
      const b = intersect(r, clip);
      if (w(b) < 1 || h(b) < 1) continue;
      if (cands.length >= max) { truncated = true; return; }
      cands.push({ owner, box: b, vertical: !cs(owner).writingMode.startsWith('horizontal') });
    }
  };
  for (const el of H.all('*:not(script):not(style):not(noscript):not(template):not(svg):not(img)', document.body)) {
    if (truncated) break;
    // checkVisibility(): false inside skipped subtrees (closed <details>, content-visibility: hidden, hidden=until-found),
    // whose Range rects Chromium still reports at the position of the next laid-out element.
    if (el.matches(CONTROLS)) { if (H.analyzable(el) && el.checkVisibility()) add(el, [el.getBoundingClientRect()], clipOf(el)); continue; }
    // Text inside a control is represented by the control's box.
    if (!H.hasDirectText(el) || H.closest(el, 'button,select,textarea,option') || !H.analyzable(el) || !el.checkVisibility()) continue;
    const clip = clipOf(el);
    for (const n of Array.from(el.childNodes)) {
      if (n.nodeType !== Node.TEXT_NODE || !n.textContent?.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      add(el, range.getClientRects(), clip);
    }
  }

  // Chain = the owner up to (not including) the lowest common ancestor: what positions this element relative to the other.
  const chain = (el: Element, stop: Element) => { const c: Element[] = []; for (let a: Element | null = el; a && a !== stop; a = H.parent(a)) c.push(a); return c; };
  const lca = (a: Element, b: Element) => {
    const up = new Set<Element>();
    for (let e: Element | null = b; e; e = H.parent(e)) up.add(e);
    let c = H.parent(a);
    while (c && !up.has(c)) c = H.parent(c);
    return c ?? document.documentElement;
  };
  const overflows = (el: Element) => el.scrollWidth - el.clientWidth > 2 || el.scrollHeight - el.clientHeight > 2;
  // Inclusive flat-tree containment: contains() stops at shadow roots and ignores slots.
  const inside = (anc: Element, el: Element) => { for (let e: Element | null = el; e; e = H.parent(e)) if (e === anc) return true; return false; };
  const ownLabel = (ctrl: Element, other: Element) => {
    if (!ctrl.matches(CONTROLS)) return false;
    // Label content (and its click target) is the flat tree, but .control and the IDREFs resolve only in the control's own tree, as the platform does.
    const label = H.closest(other, 'label');
    if (label && (label as HTMLLabelElement).control === ctrl) return true;
    const ids = (ctrl.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean);
    const root = ctrl.getRootNode() as Document | ShadowRoot;
    return ids.some((id) => { const l = root.getElementById(id); return !!l && inside(l, other); });
  };

  // Returns the exclusion reason, or '' when the overlap is a defect.
  const reason = (a: Element, b: Element): string => {
    if (inside(a, b) || inside(b, a)) return 'ancestor-descendant';
    if (H.closest(a, 'ruby') || H.closest(b, 'ruby')) return 'ruby';
    if (overflows(a) || overflows(b)) return 'owner-overflows';
    if (ownLabel(a, b) || ownLabel(b, a)) return 'own-label';
    const top = lca(a, b);
    const ca = chain(a, top), cb = chain(b, top);
    const all = [...ca, ...cb];
    if (all.some((e) => ['fixed', 'sticky'].includes(cs(e).position))) return 'fixed-sticky';
    if (all.some((e) => cs(e).transform !== 'none' || cs(e).rotate !== 'none' || cs(e).translate !== 'none' || cs(e).scale !== 'none'
      || e.getAnimations().some((x) => x.playState === 'running'))) return 'transform-animation';
    const ts = cs(top);
    if (ts.display.endsWith('grid')) {
      const ia = cs(ca.at(-1)!), ib = cs(cb.at(-1)!);
      if (ia.gridRowStart !== 'auto' && ia.gridRowStart === ib.gridRowStart && ia.gridColumnStart === ib.gridColumnStart) return 'same-grid-cell';
    }
    for (const c of [ca, cb]) {
      const abs = c.find((e) => cs(e).position === 'absolute');
      if (!abs) continue;
      if (c.some((e) => e.getAttribute('aria-hidden') === 'true' || ['presentation', 'none'].includes(e.getAttribute('role') ?? '') || parseFloat(cs(e).opacity) < 0.1)
        || cs(c[0]).pointerEvents === 'none') return 'decorative';
      if (cs(abs).zIndex !== 'auto') return 'z-index';
      const r = abs.getBoundingClientRect();
      if (r.width <= 48 && r.height <= 32) return 'badge';
    }
    return '';
  };

  const excluded: Record<string, number> = {};
  const best = new Map<Element, OverlapHit & { area: number }>();
  const reasons = new Map<string, string>();
  const ownerIds = new Map<Element, number>();
  cands.forEach((c) => ownerIds.has(c.owner) || ownerIds.set(c.owner, ownerIds.size));
  for (let i = 0; i < cands.length; i++) {
    for (let j = i + 1; j < cands.length; j++) {
      const A = cands[i], B = cands[j];
      if (A.owner === B.owner) continue;
      const x = intersect(A.box, B.box), iw = w(x), ih = h(x);
      if (iw < 2 || ih < 2) continue;
      const small = w(A.box) * h(A.box) <= w(B.box) * h(B.box) ? A.box : B.box;
      // Line-height tolerance applies on the block axis: horizontal in vertical writing modes.
      const vertical = A.vertical || B.vertical;
      if ((vertical ? iw < 0.25 * w(small) : ih < 0.25 * h(small)) || iw * ih < 0.1 * w(small) * h(small)) continue;
      // Document order: report on the later element.
      const [first, later] = A.owner.compareDocumentPosition(B.owner) & Node.DOCUMENT_POSITION_FOLLOWING ? [A, B] : [B, A];
      const pair = `${ownerIds.get(first.owner)}:${ownerIds.get(later.owner)}`;
      let why = reasons.get(pair);
      if (why === undefined) {
        reasons.set(pair, why = reason(first.owner, later.owner));
        if (why) excluded[why] = (excluded[why] ?? 0) + 1; // counted once per element pair
      }
      if (why) continue;
      const prev = best.get(later.owner);
      if (prev && prev.area >= iw * ih) continue;
      const absolute = [...chain(first.owner, lca(first.owner, later.owner)), ...chain(later.owner, lca(first.owner, later.owner))].some((e) => cs(e).position === 'absolute');
      best.set(later.owner, {
        selector: H.sel(later.owner), text: text(later.owner), other: H.sel(first.owner), otherText: text(first.owner), absolute,
        rect: later.box, otherRect: first.box, intersection: x, area: iw * ih,
      });
    }
  }
  return { hits: [...best.values()].map(({ area: _a, ...hit }) => hit), candidates: cands.length, truncated, excluded };
}

const round = (b: Box) => `${Math.round(b.left)},${Math.round(b.top)} ${Math.round(b.right - b.left)}x${Math.round(b.bottom - b.top)}`;

export const overlapCheck: Check = {
  id: 'overlap',
  async run(page, ctx) {
    await installHelpers(page);
    const f = await page.evaluate(collectOverlap, MAX_CANDIDATES);
    return f.hits.map((hit) => finding(page, ctx, {
      category: 'layout', subcategory: 'element-overlap', method: 'deterministic', detector: DETECTOR, element: hit.selector,
      // Both in normal flow: the layout itself collides. One absolutely positioned: possibly a deliberate placement.
      severity: hit.absolute ? 'minor' : 'major', confidence: hit.absolute ? 0.5 : 0.7,
      description: `"${hit.text.slice(0, 60)}" overlaps "${hit.otherText.slice(0, 60)}" (${hit.other}).`,
      expected: 'elements do not cover each other', actual: `intersection ${round(hit.intersection)} between ${round(hit.rect)} and ${round(hit.otherRect)}`,
      evidence: [{ kind: 'measurement', summary: `overlaps ${hit.other}; ${f.candidates} candidates${f.truncated ? ' (capped)' : ''}; excluded pairs: ${JSON.stringify(f.excluded)}`, data: { ...hit, candidates: f.candidates, truncated: f.truncated, excluded: f.excluded } }],
    }));
  },
};
