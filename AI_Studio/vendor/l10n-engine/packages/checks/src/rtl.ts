// Adapted from docusign/pangaea@fb981c0d5211bfc6def0aa7ae9cc95d6931db710:packages/core/src/analyzers/rtl/{rtlAnalyzer.ts,mirroringStrategy.ts,utils.ts} (MIT, © 2026 Docusign, Inc.). Modified: runs only for RTL locales against the real page; added dir attribute, computed direction, physical text-align and flex item order checks (not in upstream); the LTR flip now covers html and body and is reverted in finally; position drift maps to major, size-only drift to minor; subtrees with an explicit dir="ltr" are treated as intentional; elements the page removes or changes during the flip are not compared; inline boxes sharing a line with other inline boxes are left to the bidi algorithm; no crypto.randomUUID.
import type { InPageHelpers, Check } from './shared.ts';
import { finding, installHelpers, isRtlLocale } from './shared.ts';

const DETECTOR = 'checks/rtl@1';
const ASYMMETRY_PERCENT = 15;
const ASYMMETRY_PX = 20;

interface Rect { left: number; right: number; top: number; width: number; height: number }
interface RtlFacts {
  htmlDir: string | null; bodyDir: string | null; computedDirection: string;
  textAlign: { selector: string; value: string; text: string }[];
  order: { selector: string; direction: string; flexDirection: string; children: { selector: string; left: number; right: number }[] }[];
  mirroring: { selector: string; containerWidth: number; drift: number; widthDifference: number; heightDifference: number; thresholdPx: number; rtl: Rect; ltr: Rect }[];
}

// Runs in the page. Temporarily sets inline direction:ltr on html/body to get an LTR baseline, then restores it.
async function collectRtlFacts(opts: { percent: number; px: number }): Promise<RtlFacts> {
  const H = (globalThis as any).__l10nChecks as InPageHelpers;
  const html = document.documentElement, body = document.body;
  const facts: RtlFacts = {
    htmlDir: html.getAttribute('dir'), bodyDir: body.getAttribute('dir'), computedDirection: getComputedStyle(body).direction,
    textAlign: [], order: [], mirroring: [],
  };
  if (facts.computedDirection !== 'rtl') return facts;

  const intentionalLtr = (el: Element) => H.closest(el, '[dir]')?.getAttribute('dir')?.toLowerCase() === 'ltr';
  const elements = H.all('*:not(script):not(style):not(meta):not(link):not(noscript):not(template):not(br):not(hr):not(svg)', body)
    .filter((el) => H.analyzable(el) && !intentionalLtr(el)) as HTMLElement[];
  const toRect = (r: DOMRect): Rect => ({ left: r.left, right: r.right, top: r.top, width: r.width, height: r.height });
  const flagged = new Set<Element>();
  // E11: sel()'s shared candidate counts (T119), one map per stretch without a wait, in which the DOM cannot change.
  let counts = new Map<Node, Map<string, number>>();

  for (const el of elements) {
    const s = getComputedStyle(el);
    // Physical left alignment set on this element (not inherited) pushes RTL text to the wrong side.
    if (H.hasDirectText(el) && s.direction === 'rtl' && s.textAlign === 'left' && (!H.parent(el) || getComputedStyle(H.parent(el)!).textAlign !== 'left')) {
      facts.textAlign.push({ selector: H.sel(el, counts), value: s.textAlign, text: (el.textContent ?? '').trim().slice(0, 80) });
    }
    if ((s.display === 'flex' || s.display === 'inline-flex') && s.flexDirection.startsWith('row')) {
      const kids = Array.from(el.children).filter((c) => H.analyzable(c) && !['absolute', 'fixed'].includes(getComputedStyle(c).position));
      if (kids.length < 2) continue;
      const rects = kids.map((c) => c.getBoundingClientRect());
      const sameRow = rects.every((r) => Math.abs(r.top + r.height / 2 - (rects[0].top + rects[0].height / 2)) < rects[0].height / 2);
      // DOM order running left-to-right means the row was not mirrored.
      if (sameRow && rects.every((r, i) => i === 0 || r.left >= rects[i - 1].right - 1)) {
        facts.order.push({ selector: H.sel(el, counts), direction: s.direction, flexDirection: s.flexDirection,
          children: kids.map((c, i) => ({ selector: H.sel(c, counts), left: rects[i].left, right: rects[i].right })) });
        flagged.add(el);
      }
    }
  }

  const before = new Map(elements.map((el) => [el, el.getBoundingClientRect()]));
  // Go through the attribute, not el.style: Chromium re-serialises a touched CSSOM style as style="" even after removeAttribute.
  const saved = [html, body].map((el) => [el, el.getAttribute('style')] as const);
  // The page can change during the flip (an SPA rendering fetched data): a removed element measures 0x0 and a changed
  // subtree resizes, so neither is compared (prompt 45: the cause of a timing-dependent asymmetric-layout finding).
  const changed = new Set<Node>();
  // A change inside a shadow root also marks its host chain, as a light-DOM change marks its ancestors (contains() stops at the root).
  const mark = (n: Node): void => { changed.add(n); const r = n.getRootNode(); if (r instanceof ShadowRoot) mark(r.host); };
  const watch = new MutationObserver((rs) => { for (const r of rs) mark(r.target); });
  // attributes: a page restyle (class, style) moves elements too. The check's own write is the style of html and body, which are never compared.
  const roots = new Set(H.shadowRoots());
  for (const root of [body, ...roots]) watch.observe(root, { childList: true, characterData: true, attributes: true, subtree: true });
  let after: Map<HTMLElement, DOMRect>;
  try {
    for (const [el, style] of saved) el.setAttribute('style', `${style ?? ''};direction:ltr`);
    await H.waitForLayout();
    after = new Map(elements.map((el) => [el, el.getBoundingClientRect()]));
    for (const r of watch.takeRecords()) mark(r.target);
    // A root attached during the flip was not observed (T73): its host changed.
    for (const r of H.shadowRoots()) if (!roots.has(r)) mark(r.host);
  } finally {
    watch.disconnect();
    for (const [el, style] of saved) style === null ? el.removeAttribute('style') : el.setAttribute('style', style);
  }
  const changedNodes = [...changed];
  counts = new Map();
  const unstable = (el: Element) => !el.isConnected || changedNodes.some((n) => el.contains(n));

  const containerWidth = html.getBoundingClientRect().width;
  const drifts = new Map<Element, number>();
  for (const el of elements) {
    try {
      let inherited = false;
      for (let a = H.parent(el); a; a = H.parent(a)) if (flagged.has(a)) inherited = true;
      if (inherited || flagged.has(el)) { flagged.add(el); continue; }
      // Inline boxes inside running text are reordered by the bidi algorithm, not by layout: text beside them, or another
      // inline box on the same line (prompt 46: "<span>Total</span> <strong>€9</strong>" was reported as asymmetric).
      // Atomic inlines (inline-block, inline-flex) are bidi neutrals laid out in paragraph direction, so they stay compared.
      // A display:contents box (a slot, a wrapper element) has no box of its own, so its children share the line with its
      // parent's other children (T72 for slots, T85 for any wrapper).
      const contents = (n: Node): boolean => n instanceof Element && getComputedStyle(n).display === 'contents';
      const flat = (n: Node): Node[] => !contents(n) ? [n]
        : (n instanceof HTMLSlotElement ? n.assignedNodes({ flatten: true }) : Array.from(((n as Element).shadowRoot ?? n).childNodes)).flatMap(flat);
      let p = H.parent(el); while (p && contents(p)) p = H.parent(p);
      const d = getComputedStyle(el).display;
      const kids = p ? Array.from((p.shadowRoot ?? p).childNodes).flatMap(flat) : [];
      if (d.startsWith('inline') && p && (kids.some((n) => n.nodeType === Node.TEXT_NODE && n.textContent?.trim()) ||
        (d === 'inline' && kids.some((c) => c !== el && c instanceof Element && getComputedStyle(c).display === 'inline')))) continue;
      if (unstable(el)) continue;
      const b = before.get(el)!, a = after.get(el)!;
      // Mirrored: distance from the right edge in RTL equals distance from the left edge in LTR.
      const drift = Math.abs(containerWidth - b.right - a.left);
      const widthDifference = Math.abs(b.width - a.width), heightDifference = Math.abs(b.height - a.height);
      drifts.set(el, drift);
      const thresholdPx = Math.max((b.width * opts.percent) / 100, opts.px);
      let parentDrift: number | undefined;
      for (let p = H.parent(el); p && parentDrift === undefined; p = H.parent(p)) parentDrift = drifts.get(p);
      if (parentDrift !== undefined && Math.abs(drift - parentDrift) < opts.px) continue;
      if (drift > thresholdPx || widthDifference > thresholdPx || heightDifference > thresholdPx) {
        flagged.add(el);
        facts.mirroring.push({ selector: H.sel(el, counts), containerWidth, drift, widthDifference, heightDifference, thresholdPx, rtl: toRect(b), ltr: toRect(a) });
      }
    } catch {
      // Skip nodes that fail to measure.
    }
  }
  return facts;
}

export const rtlCheck: Check = {
  id: 'rtl',
  async run(page, ctx) {
    const locale = ctx.expectedLocale ?? ctx.locale;
    if (!isRtlLocale(locale)) return [];
    await installHelpers(page);
    const f = await page.evaluate(collectRtlFacts, { percent: ASYMMETRY_PERCENT, px: ASYMMETRY_PX });
    const base = { category: 'rtl', method: 'deterministic', detector: DETECTOR } as const;
    const dirs = { htmlDir: f.htmlDir, bodyDir: f.bodyDir, computedDirection: f.computedDirection };
    const out = [];
    const declared = [f.htmlDir, f.bodyDir].map((d) => d?.trim().toLowerCase());

    // Page-level dir findings do not depend on width: report them at the default viewport only.
    if (!ctx.viewport && !declared.includes('rtl')) {
      const auto = declared.includes('auto');
      out.push(finding(page, ctx, { ...base, subcategory: 'missing-dir-rtl', element: 'html', severity: auto ? 'minor' : 'major', confidence: 1,
        description: auto ? `RTL locale "${locale}" relies on dir="auto" instead of dir="rtl".` : `RTL locale "${locale}" but neither <html> nor <body> has dir="rtl".`,
        expected: '<html dir="rtl">', actual: `html dir=${JSON.stringify(f.htmlDir)}, body dir=${JSON.stringify(f.bodyDir)}`,
        evidence: [{ kind: 'dom', summary: `dir attributes: html=${f.htmlDir ?? '(absent)'}, body=${f.bodyDir ?? '(absent)'}; computed body direction=${f.computedDirection}`, data: dirs }] }));
    } else if (!ctx.viewport && f.computedDirection !== 'rtl') {
      out.push(finding(page, ctx, { ...base, subcategory: 'css-direction-override', element: 'body', severity: 'major', confidence: 1,
        description: 'dir="rtl" is declared but CSS renders the body left-to-right.', expected: 'computed direction: rtl', actual: `computed direction: ${f.computedDirection}`,
        evidence: [{ kind: 'measurement', summary: `getComputedStyle(body).direction = ${f.computedDirection}`, data: dirs }] }));
    }

    for (const o of f.order) {
      out.push(finding(page, ctx, { ...base, subcategory: 'unmirrored-order', element: o.selector, severity: 'major', confidence: 0.8,
        description: 'Row items keep left-to-right order on an RTL page: the first item is leftmost instead of rightmost.',
        expected: 'first item at the right edge (DOM order runs right to left)', actual: `DOM order runs left to right (direction: ${o.direction}, flex-direction: ${o.flexDirection})`,
        evidence: [{ kind: 'measurement', summary: o.children.map((c, i) => `#${i} left=${Math.round(c.left)}`).join(', '), data: o }] }));
    }
    for (const m of f.mirroring) {
      const position = m.drift > m.thresholdPx;
      out.push(finding(page, ctx, { ...base, subcategory: 'asymmetric-layout', element: m.selector, severity: position ? 'major' : 'minor', confidence: 0.7,
        description: position ? `Element does not mirror between RTL and LTR (position asymmetry ${Math.round(m.drift)}px).` : 'Element changes size when direction flips between RTL and LTR.',
        expected: `mirror-image position/size within ${Math.round(m.thresholdPx)}px`,
        actual: `drift ${Math.round(m.drift)}px, width diff ${Math.round(m.widthDifference)}px, height diff ${Math.round(m.heightDifference)}px`,
        evidence: [{ kind: 'measurement', summary: `RTL rect left=${Math.round(m.rtl.left)} right=${Math.round(m.rtl.right)}; LTR rect left=${Math.round(m.ltr.left)} right=${Math.round(m.ltr.right)}; container ${Math.round(m.containerWidth)}px`, data: m }],
        reproduction: ['Measure the element on the RTL page', 'Set direction:ltr on html and body', 'Compare: (containerWidth - rtl.right) should equal ltr.left'] }));
    }
    for (const t of f.textAlign) {
      out.push(finding(page, ctx, { ...base, subcategory: 'physical-text-align', element: t.selector, severity: 'minor', confidence: 0.6,
        description: 'Text uses text-align: left on an RTL page; use text-align: start.', expected: 'text-align: start (renders right-aligned in RTL)', actual: 'text-align: left',
        evidence: [{ kind: 'measurement', summary: `computed text-align=${t.value}, direction=rtl`, data: t }] }));
    }
    return out;
  },
};
