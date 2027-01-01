// Adapted from docusign/pangaea@fb981c0d5211bfc6def0aa7ae9cc95d6931db710:packages/core/src/analyzers/layoutStability/{layoutStabilityAnalyzer.ts,selfOverflowAnalyzerStrategy.ts,parentOverflowAnalyzerStrategy.ts,utils.ts} (MIT, © 2026 Docusign, Inc.). Modified: FIXED the skip of elements/parents whose overflow is not visible (clipped text is now reported as predicted-clipping; only auto/scroll is skipped); the pseudolocalizer is replaced by a per-word in-page expander (no placeholder mangling, no full-width CJK padding); text is restored in finally (unless the page rewrote it meanwhile); elements the page changes, moves or resizes during the measurement window are not compared; parent hits are deduplicated against self hits; results are method "pseudo" findings.
import type { InPageHelpers, Check } from './shared.ts';
import { finding, installHelpers } from './shared.ts';

const DETECTOR = 'checks/predictive-overflow@1';
// shortcut: one expansion factor for every target locale; make it per-locale if benchmark data shows over/under-reporting.
export const EXPANSION = 0.4;
const DELTA_PERCENT = 5;
const DELTA_PX = 10;

interface PredictFact {
  kind: 'predicted-overflow' | 'predicted-clipping'; via: 'self' | 'parent'; selector: string; parent?: string; text: string;
  overflowX: string; overflowY: string; deltaX: number; deltaY: number; thresholdX: number; thresholdY: number;
  before: { scrollWidth: number; clientWidth: number; scrollHeight: number; clientHeight: number };
  after: { scrollWidth: number; clientWidth: number; scrollHeight: number; clientHeight: number };
}

// Runs in the page. Mutates direct text nodes temporarily; page MutationObservers will see it.
// `only`: the second pass (T90) measures the whole page again but reports only these elements.
async function predictOverflow(o: { expansion: number; percent: number; px: number }, only?: Set<HTMLElement>): Promise<PredictFact[]> {
  const H = (globalThis as any).__l10nChecks as InPageHelpers;
  const FILL = 'ăéîõüçñ';
  // Lengthen every word so wrap points stay where they are (a single long tail would overflow any narrow box).
  const expand = (t: string) => t.replace(/\S+/g, (w) => w + Array.from({ length: Math.ceil(w.length * o.expansion) }, (_, i) => FILL[i % FILL.length]).join(''));
  const elements = [document.body, ...H.all('*:not(script):not(style):not(noscript):not(template):not(br):not(hr):not(svg)', document.body)]
    .filter((el) => H.analyzable(el)) as HTMLElement[];
  const snap = (el: HTMLElement) => ({ rect: el.getBoundingClientRect(), scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight });
  const before = new Map(elements.map((el) => [el, snap(el)]));
  const originals = new Map<Text, [original: string, expanded: string]>();
  // The page can change during the measurement window (an SPA rendering fetched data): a measurement of changed content
  // is not a prediction about the original text, so elements whose subtree changed are not compared (prompt 46).
  const changed = new Set<Node>();
  const own = (r: MutationRecord) => r.type === 'characterData' && originals.has(r.target as Text);
  // A change inside a shadow root also marks its host chain, as a light-DOM change marks its ancestors (contains() stops at the root).
  const mark = (n: Node): void => { changed.add(n); const r = n.getRootNode(); if (r instanceof ShadowRoot) mark(r.host); };
  // attributes: a page restyle (class, style) changes the measurement too; the check itself writes only text. Held
  // apart because a restyle of an ancestor also spoils the measurement, even when nothing moves (T89).
  const restyled = new Set<Node>();
  const climb = (set: Set<Node>, n: Node): void => { set.add(n); const r = n.getRootNode(); if (r instanceof ShadowRoot) climb(set, r.host); };
  // A restyle inside the element, on it, or on one of its flat-tree ancestors.
  const hits = (set: Set<Node>, el: HTMLElement) => {
    for (const n of set) if (el.contains(n)) return true;
    for (let a = H.parent(el); a; a = H.parent(a)) if (set.has(a)) return true;
    return false;
  };
  const record = (r: MutationRecord) => { if (own(r)) return; if (r.type === 'attributes') climb(restyled, r.target); else mark(r.target); };
  const watch = new MutationObserver((rs) => { for (const r of rs) record(r); });
  const roots = new Set(H.shadowRoots());
  for (const root of [document.body, ...roots]) watch.observe(root, { childList: true, characterData: true, attributes: true, subtree: true });
  // T123/T131: an <html> attribute change (a theme or dir switch) can restyle every element, but it spoils only the
  // measurements whose layout it changes; a style written every frame (a scroll-progress bar) changes none. The snapshots
  // see only the state at their own time, so <html> as at `before` and as at `after` is compared on the expanded layout.
  // shortcut: a CSS transition started and undone between the snapshots is not seen; compare per record if one shows up.
  const html = document.documentElement, HTML_ATTRS = ['class', 'dir', 'lang', 'style'];
  const htmlState = () => HTML_ATTRS.map((a) => html.getAttribute(a));
  const setHtml = (s: (string | null)[]) => HTML_ATTRS.forEach((a, i) => { const v = s[i]; if (v === null) html.removeAttribute(a); else html.setAttribute(a, v); });
  const lay = (el: HTMLElement) => [el.offsetLeft, el.offsetTop, el.offsetWidth, el.offsetHeight, el.scrollWidth, el.clientWidth, el.scrollHeight, el.clientHeight].join();
  const html0 = htmlState();
  let after: Map<HTMLElement, ReturnType<typeof snap>>;
  try {
    for (const el of elements) for (const n of Array.from(el.childNodes)) {
      if (n.nodeType === Node.TEXT_NODE && n.textContent?.trim()) { const e = expand(n.textContent); originals.set(n as Text, [n.textContent, e]); n.textContent = e; }
    }
    await H.waitForLayout();
    after = new Map(elements.map((el) => [el, snap(el)]));
    const html1 = htmlState();
    if (JSON.stringify(html1) !== JSON.stringify(html0)) {
      const now = elements.map(lay); setHtml(html0); const then = elements.map(lay); setHtml(html1);
      elements.forEach((el, i) => { if (now[i] !== then[i]) climb(restyled, el); });
    }
    for (const r of watch.takeRecords()) record(r);
    // A root attached during the window was not observed (T73): its host changed.
    for (const r of H.shadowRoots()) if (!roots.has(r)) mark(r.host);
  } finally {
    watch.disconnect();
    // A text node the page rewrote meanwhile keeps the page's text.
    for (const [n, [t, e]] of originals) if (n.data === e) n.data = t; else mark(n);
  }
  const changedNodes = [...changed];
  // Geometric guard (T57): a page change elsewhere (a live counter beside the element) spoils a measurement only if it
  // moved or resized what is measured, whatever the visual order (reverse flex, RTL, grid, centring). Re-measure the
  // restored page and compare sizes and the offset inside the parent with the original layout.
  // shortcut: compared in the original-text layout, not the expanded one; a change that is undone within the window passes.
  let settled: Map<HTMLElement, ReturnType<typeof snap>> | undefined;
  if (changedNodes.length || restyled.size) { await H.waitForLayout(); settled = new Map(elements.map((el) => [el, snap(el)])); }
  const box = (x: ReturnType<typeof snap>) => [x.rect.width, x.rect.height, x.scrollWidth, x.clientWidth, x.scrollHeight, x.clientHeight].join();
  const resized = (el: HTMLElement) => !!settled && box(before.get(el)!) !== box(settled.get(el)!);
  const shifted = (el: HTMLElement, p: HTMLElement) => {
    if (!settled) return false;
    const b = before.get(el)!.rect, bp = before.get(p)!.rect, s = settled.get(el)!.rect, sp = settled.get(p)!.rect;
    return b.left - bp.left !== s.left - sp.left || b.top - bp.top !== s.top - sp.top;
  };
  const moved = (el: HTMLElement) => !el.isConnected || changedNodes.some((n) => el.contains(n)) || resized(el);
  // T90: an element skipped only for a restyle is measured again once the page stops restyling it (second pass below).
  const retry = new Set<HTMLElement>();
  const unstable = (el: HTMLElement) => {
    if (moved(el)) return true;
    if (!hits(restyled, el)) return false;
    if (!only) retry.add(el);
    return true;
  };

  const threshold = (dim: number) => Math.max(o.px, (o.percent / 100) * dim);
  const kindOf = (s: CSSStyleDeclaration) => (s.overflowX === 'visible' && s.overflowY === 'visible' ? 'predicted-overflow' : 'predicted-clipping') as PredictFact['kind'];
  const scrolls = (s: CSSStyleDeclaration) => ['auto', 'scroll'].includes(s.overflowX) || ['auto', 'scroll'].includes(s.overflowY);
  const dims = (x: ReturnType<typeof snap>) => ({ scrollWidth: x.scrollWidth, clientWidth: x.clientWidth, scrollHeight: x.scrollHeight, clientHeight: x.clientHeight });
  const text = (el: Element) => (el.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 120);
  const out: PredictFact[] = [];
  const counts = new Map<Node, Map<string, number>>(); // E11: the DOM does not change from here to the return, so sel() counts each candidate once (T119)
  const selfFlagged = new Set<Element>();

  for (const el of elements) {
    const s = getComputedStyle(el);
    if (!H.hasDirectText(el) || scrolls(s) || unstable(el)) continue;
    const b = before.get(el)!, a = after.get(el)!;
    if (b.clientWidth === 0 && b.clientHeight === 0) continue;
    // Already overflowing: the current-state overflow check reports it.
    if (b.scrollWidth - b.clientWidth > 2 || b.scrollHeight - b.clientHeight > 2) continue;
    const deltaX = (a.scrollWidth - a.clientWidth) - (b.scrollWidth - b.clientWidth);
    const deltaY = (a.scrollHeight - a.clientHeight) - (b.scrollHeight - b.clientHeight);
    const thresholdX = threshold(b.clientWidth), thresholdY = threshold(b.clientHeight);
    if (deltaX > thresholdX || deltaY > thresholdY) {
      selfFlagged.add(el);
      // Expansion would end in ellipsis/clamp truncation whose full text stays in the tooltip: intentional accessible truncation (same rule as the overflow check).
      if ((s.textOverflow === 'ellipsis' || (s.getPropertyValue('-webkit-line-clamp') || 'none') !== 'none') && H.fullTextSource(el, (el.textContent ?? '').trim().replace(/\s+/g, ' ')) === 'title') continue;
      if (!only || only.has(el)) out.push({ kind: kindOf(s), via: 'self', selector: H.sel(el, counts), text: text(el), overflowX: s.overflowX, overflowY: s.overflowY, deltaX, deltaY, thresholdX, thresholdY, before: dims(b), after: dims(a) });
    }
  }
  for (const el of elements) {
    const parent = H.parent(el);
    if (!parent || selfFlagged.has(el) || selfFlagged.has(parent)) continue;
    const ps = getComputedStyle(parent);
    if (scrolls(ps)) continue;
    const b = before.get(el), a = after.get(el), bp = before.get(parent as HTMLElement), ap = after.get(parent as HTMLElement);
    if (!b || !a || !bp || !ap || bp.clientWidth === 0 || bp.clientHeight === 0) continue;
    if (moved(el) || resized(parent as HTMLElement) || shifted(el, parent as HTMLElement) || unstable(el)) continue;
    // Pre-existing overflow is the current-state check's job.
    if (b.rect.left < bp.rect.left || b.rect.top < bp.rect.top || b.rect.right > bp.rect.right || b.rect.bottom > bp.rect.bottom) continue;
    const deltaX = Math.max(0, a.rect.right - ap.rect.right, ap.rect.left - a.rect.left);
    const deltaY = Math.max(0, a.rect.bottom - ap.rect.bottom, ap.rect.top - a.rect.top);
    const thresholdX = threshold(bp.clientWidth), thresholdY = threshold(bp.clientHeight);
    if ((deltaX > thresholdX || deltaY > thresholdY) && (!only || only.has(el))) {
      out.push({ kind: kindOf(ps), via: 'parent', selector: H.sel(el, counts), parent: H.sel(parent, counts), text: text(el), overflowX: ps.overflowX, overflowY: ps.overflowY, deltaX, deltaY, thresholdX, thresholdY, before: dims(b), after: dims(a) });
    }
  }
  if (only || !retry.size) return out;
  // Wait until no restyle has touched a retried element for QUIET_MS, at most CAP_MS (the explorer's SETTLE values); one
  // still restyled then (a carousel, an animation driven by class changes) stays skipped.
  const QUIET_MS = 200, CAP_MS = 2000;
  const t0 = performance.now();
  const last = new Map([...retry].map((el) => [el, t0]));
  const calm = () => [...retry].filter((el) => performance.now() - last.get(el)! >= QUIET_MS);
  const seen = new Set<Node>();
  const w = new MutationObserver((rs) => {
    for (const r of rs) climb(seen, r.target);
    for (const el of retry) if (hits(seen, el)) last.set(el, performance.now());
    seen.clear();
  });
  for (const root of [document.body, ...H.shadowRoots()]) w.observe(root, { attributes: true, subtree: true });
  while (calm().length < retry.size && performance.now() - t0 < CAP_MS) await new Promise((r) => setTimeout(r, 25));
  w.disconnect();
  const ready = calm();
  return ready.length ? [...out, ...await predictOverflow(o, new Set(ready))] : out;
}

export const predictiveOverflowCheck: Check = {
  id: 'predictive-overflow',
  async run(page, ctx) {
    // Expansion predicts how a translation of the source text will fit. On a page already in another language the real
    // translation is rendered and the current-state overflow check measures it; inflating it again predicts nothing.
    const lang = (l: string) => l.split(/[-_]/)[0].toLowerCase();
    if (lang(ctx.locale) !== lang(ctx.baselineLocale ?? ctx.locale)) return [];
    await installHelpers(page);
    const facts = await page.evaluate(predictOverflow, { expansion: EXPANSION, percent: DELTA_PERCENT, px: DELTA_PX });
    return facts.map((f) => finding(page, ctx, {
      category: 'layout', subcategory: f.kind, method: 'pseudo', detector: DETECTOR, element: f.selector,
      severity: f.kind === 'predicted-clipping' ? 'major' : 'minor', confidence: 0.6,
      description: `With text ${Math.round(EXPANSION * 100)}% longer, "${f.text.slice(0, 60)}" would ${f.kind === 'predicted-clipping' ? 'be clipped' : 'overflow'}${f.via === 'parent' ? ` its parent ${f.parent}` : ''}.`,
      expected: `layout absorbs ${Math.round(EXPANSION * 100)}% text expansion`,
      actual: `new overflow ${Math.round(f.deltaX)}px horizontal / ${Math.round(f.deltaY)}px vertical (thresholds ${Math.round(f.thresholdX)}/${Math.round(f.thresholdY)}px)`,
      evidence: [{ kind: 'measurement', summary: `${f.via}: overflow-x=${f.overflowX} overflow-y=${f.overflowY}; before scroll/client ${f.before.scrollWidth}/${f.before.clientWidth}, after ${f.after.scrollWidth}/${f.after.clientWidth}`, data: f }],
      reproduction: [`Lengthen every word of each visible text node by ${Math.round(EXPANSION * 100)}%`, 'Compare scroll/client sizes and rects with the original layout'],
    }));
  },
};
