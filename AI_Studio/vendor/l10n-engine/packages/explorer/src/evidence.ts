// Evidence for explorer findings: readable reproduction steps and the one screenshot per observation that found something.
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { selectors, type ElementHandle, type Locator, type Page } from 'playwright';
import type { Finding } from '@l10n/core';
import type { Action } from './actions.ts';
import type { UiElement } from './state.ts';

export const REDACTED_STEP = '«redacted»';
const SENSITIVE_AUTOCOMPLETE = /(^|\s)(cc-[a-z-]+|current-password|new-password|one-time-code)(\s|$)/i;

/** Password fields and autocomplete cc-* / current-password / new-password / one-time-code. */
export function isSensitive(e: UiElement | undefined): boolean {
  return !!e && (e.inputType === 'password' || SENSITIVE_AUTOCOMPLETE.test(e.autocomplete ?? ''));
}

const describe = (id: string, byId: Map<string, UiElement>) => {
  const e = byId.get(id);
  return e ? `${e.name ? `"${e.name}" ` : ''}(${e.selector})` : `element ${id}`;
};

/**
 * Human-readable steps from a fresh context. `elements` (any snapshots' elements) name the controls and mark sensitive
 * fields, whose fill values become «redacted». Cookies and storage are never part of a trace.
 */
export function toReproduction(startUrl: string, contextLocale: string, trace: Action[], elements: UiElement[] = []): string[] {
  const byId = new Map(elements.map((e) => [e.id, e]));
  return [`Open a new browser context with locale ${contextLocale}`, `Go to ${startUrl}`, ...trace.map((a) => {
    switch (a.kind) {
      case 'navigate': return `Go to ${a.url}`;
      case 'click': return `Click ${describe(a.elementId, byId)}`;
      case 'fill': return `Fill ${describe(a.elementId, byId)} with ${isSensitive(byId.get(a.elementId)) ? REDACTED_STEP : JSON.stringify(a.value)} (variant ${a.variant})`;
      case 'submit': return `Submit form ${a.formId}`;
      case 'switch-locale': return `Switch the locale to ${a.locale}`;
      case 'reload': return 'Reload the page';
      case 'back': return 'Go back';
    }
  })];
}

/** "U+0065 U+0301" for evidence of invisible differences. */
export const codePoints = (s: string) => [...s].map((c) => `U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`).join(' ');

/**
 * Always masked in screenshots (Phase 4 T01), conservatively: every field that shows a value (any input but buttons,
 * checkboxes, radios, ranges and colours; textareas; selects), every editable region, and every embedded frame or plugin,
 * whose contents the parent page cannot mask. Password, card (cc-*) and one-time-code fields are inputs, so all covered.
 */
export const ALWAYS_MASKED = [
  'input:not([type=hidden i]):not([type=checkbox i]):not([type=radio i]):not([type=button i]):not([type=submit i]):not([type=reset i]):not([type=image i]):not([type=range i]):not([type=color i])',
  'textarea', 'select', '[contenteditable]:not([contenteditable=false i])', 'iframe', 'frame', 'object', 'embed',
].join(', ');

/** mkdir -p, owner-only (0700) on POSIX. Windows ignores POSIX modes: the folder keeps the ACL it inherits. */
export async function ownerOnlyDir(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') await chmod(dir, 0o700); // mkdir's mode does not apply to a folder that already existed
  return dir;
}

/**
 * T104: a main-world selector engine, `l10n-closed="<css>"`, that finds the matches of <css> inside recorded closed shadow
 * roots (the T82 store) and every root nested in them, which Playwright's own engines cannot enter, so `mask` covers them at
 * capture time like any other field. With no closed roots it matches nothing; with some, a non-CSS selector throws (fail closed).
 * Registered at import: a page's main-world selector script made before registration lacks the engine (its masks then fail).
 */
const closedMasks = selectors.register('l10n-closed', () => {
  const queryAll = (root: ParentNode, body: string): Element[] => {
    const css = JSON.parse(body) as string, closed: WeakMap<Element, ShadowRoot> | undefined = (globalThis as any)[Symbol.for('l10n.closedShadowRoots')];
    const out: Element[] = [];
    const visit = (n: ParentNode, inClosed: boolean) => {
      for (const e of Array.from(n.querySelectorAll('*'))) {
        const r = e.shadowRoot ?? closed?.get(e);
        if (!r) continue;
        const c = inClosed || !e.shadowRoot;
        if (c) out.push(...Array.from(r.querySelectorAll(css)));
        visit(r, c);
      }
    };
    if (closed) visit(root, false);
    return out;
  };
  return { query: (root: ParentNode, body: string) => queryAll(root, body)[0] ?? null, queryAll };
}).catch((e: Error) => { if (!/already registered/.test(e.message)) throw e; }); // registered by another copy of this module
closedMasks.catch(() => {}); // a failure surfaces in maskedScreenshot, not as an unhandled rejection at import

/**
 * T126, T136–T138, in the page: Playwright pins each mask at its field's viewport box once, so a field that moves before the
 * capture (a scroll of the page or of any container, also inside shadow roots, an animation, a layout shift) or a field that
 * appears leaves a value bare. `start` pauses the page's script scrolling (its scroll methods and scrollTop/Left setters are
 * no-ops; nothing on screen changes), records every masked field (`masks` as CSS, through open and recorded closed roots)
 * with its box, and samples the boxes every frame; it returns the selectors that are not CSS, whose fields the caller adds.
 * `stop` restores scrolling and says whether any box or the set of fields changed.
 */
function maskGuard(arg: { start: string[] } | 'stop'): string[] | boolean {
  const w = window as any, k = Symbol.for('l10n.maskGuard');
  const box = (e: Element) => { const r = e.getBoundingClientRect(); return `${r.x},${r.y},${r.width},${r.height}`; };
  const fields = (masks: string[]) => {
    const closed: WeakMap<Element, ShadowRoot> | undefined = w[Symbol.for('l10n.closedShadowRoots')], roots: ParentNode[] = [document];
    for (let i = 0; i < roots.length; i++) for (const e of Array.from(roots[i].querySelectorAll('*'))) { const r = e.shadowRoot ?? closed?.get(e); if (r) roots.push(r); }
    const els: Element[] = [], other: string[] = [];
    for (const s of masks) try { for (const r of roots) els.push(...Array.from(r.querySelectorAll(s))); } catch { other.push(s); }
    return { els, other };
  };
  const g = w[k] ??= { saved: [] as [object, string, PropertyDescriptor][] };
  const restore = () => { for (const [o, p, d] of g.saved.splice(0)) Object.defineProperty(o, p, d); cancelAnimationFrame(g.raf); };
  if (arg === 'stop') {
    if (!g.css) return true; // a new document: fail closed
    restore();
    const now = fields(g.css).els;
    // shortcut: a field that appears only under a non-CSS mask selector is not seen here; re-resolve those selectors if one is configured in practice.
    return g.moved || g.els.some((e: Element, i: number) => box(e) !== g.boxes[i]) || now.length !== g.n || now.some((e, i) => e !== g.els[i]);
  }
  restore();
  const { els, other } = fields(arg.start);
  Object.assign(g, { css: arg.start.filter((s) => !other.includes(s)), els, n: els.length, boxes: els.map(box), moved: false });
  g.add = (more: Element[]) => { g.els.push(...more); g.boxes.push(...more.map(box)); };
  const tick = () => { if (g.els.some((e: Element, i: number) => box(e) !== g.boxes[i])) g.moved = true; g.raf = requestAnimationFrame(tick); };
  g.raf = requestAnimationFrame(tick);
  for (const [o, ps] of [[window, ['scroll', 'scrollTo', 'scrollBy']], [Element.prototype, ['scroll', 'scrollTo', 'scrollBy', 'scrollIntoView', 'scrollIntoViewIfNeeded', 'scrollTop', 'scrollLeft']]] as const) {
    for (const p of ps) {
      const d = Object.getOwnPropertyDescriptor(o, p);
      if (!d) continue;
      try {
        Object.defineProperty(o, p, d.set ? { ...d, set() {} } : { ...d, value() {} });
        g.saved.push([o, p, d]);
      } catch { /* not configurable: a scroll through it still moves the fields, which withholds the shot */ }
    }
  }
  return other;
}

/**
 * A screenshot of a page (viewport, or `fullPage`) or of one element (a crop) with ALWAYS_MASKED and `maskSelectors` painted
 * over in solid magenta. Playwright resolves the mask boxes at capture time, after any scroll or resize. Throws, so the
 * caller writes nothing, when a selector is invalid or a masked field moved or appeared during the capture (maskGuard).
 * Nothing on the page (values, DOM) is changed.
 */
export async function maskedScreenshot(target: Page | Locator | ElementHandle, opts: { maskSelectors?: string[]; fullPage?: boolean } = {}): Promise<Buffer> {
  const page = 'mainFrame' in target ? target : 'page' in target ? target.page() : (await target.ownerFrame())!.page();
  const masks = [ALWAYS_MASKED, ...(opts.maskSelectors ?? [])];
  await closedMasks;
  const mask = masks.flatMap((s) => [page.locator(s), page.locator(`l10n-closed=${JSON.stringify(s)}`)]);
  if (!('mainFrame' in target)) await target.scrollIntoViewIfNeeded(); // a crop's own scroll, done before the guard starts
  let png: Buffer;
  try {
    // An invalid selector throws in evaluateAll instead of masking nothing.
    for (const s of await page.evaluate(maskGuard, { start: masks }) as string[]) await page.locator(s).evaluateAll((els) => (window as any)[Symbol.for('l10n.maskGuard')].add(els));
    png = await ('mainFrame' in target ? target.screenshot({ mask, maskColor: '#FF00FF', fullPage: !!opts.fullPage }) : target.screenshot({ mask, maskColor: '#FF00FF' }));
  } catch (e) {
    await page.evaluate(maskGuard, 'stop' as const).catch(() => {}); // resume the page's scrolling
    throw e;
  }
  if (await page.evaluate(maskGuard, 'stop' as const).catch(() => true)) throw new Error('a masked field moved or appeared during the capture, so the masks may be misplaced');
  return png;
}

/**
 * Phase 4 T16: the bounding box and a masked crop of a finding's element, on the page as it is now. Nothing for page-level
 * findings (no element, `html`, a bare tag name), an element that is not on the page once, or one with no size. Fails
 * closed as attachScreenshot does: if masking or capture fails, no PNG is written and the finding says so.
 */
export async function attachElementCrop(page: Page, f: Finding, artifactsDir: string, maskSelectors?: string[]): Promise<boolean> {
  if (!f.element || /^[a-z][a-z0-9-]*$/i.test(f.element)) return false;
  let loc: Locator | ElementHandle;
  try {
    loc = page.locator(f.element);
    const n = await loc.count();
    if (n === 0 && f.element.includes('>>')) {
      // T97: Playwright cannot enter closed shadow roots; resolve "host >> path" through the T82 store instead.
      const h = await closedRootElement(page, f.element, [ALWAYS_MASKED, ...(maskSelectors ?? [])]);
      if (!h) return false;
      loc = h;
    } else if (n !== 1) return false;
  } catch { return false; } // not a CSS selector (a resource key)
  const box = await loc.boundingBox().catch(() => null);
  if (!box || box.width < 1 || box.height < 1) return false;
  const rounded = Object.fromEntries(Object.entries(box).map(([k, v]) => [k, Math.round(v)]));
  const path = join(artifactsDir, `${f.id}-element.png`);
  try {
    const png = await maskedScreenshot(loc, { maskSelectors });
    await ownerOnlyDir(artifactsDir);
    await writeFile(path, png, { mode: 0o600 });
  } catch (e) {
    f.evidence.push({ kind: 'measurement', summary: `element box ${JSON.stringify(rounded)}; crop withheld (masking or capture failed): ${(e as Error).message.split('\n')[0]}`, data: { box: rounded } });
    return false;
  }
  f.artifacts.push(path);
  f.evidence.push({ kind: 'screenshot', summary: `masked crop of ${f.element}`, data: { path, box: rounded, viewport: page.viewportSize() } });
  return true;
}

/**
 * T97: the element at a "host >> … >> path" selector (each segment unique in the previous element's open or recorded closed
 * root), or null. Also null when an element matching `masks` inside any shadow root overlaps it: Playwright's masks cannot
 * reach closed roots, so such a crop could show a field unmasked (fail closed).
 */
async function closedRootElement(page: Page, selector: string, masks: string[]): Promise<ElementHandle | null> {
  const h = await page.evaluateHandle(([selector, masks]) => {
    const closed: WeakMap<Element, ShadowRoot> | undefined = (globalThis as any)[Symbol.for('l10n.closedShadowRoots')];
    let el: Element | null = null;
    for (const s of selector.split('>>').map((x) => x.trim())) {
      const scope: ParentNode | null | undefined = el ? el.shadowRoot ?? closed?.get(el) : document;
      const hits: NodeListOf<Element> | undefined = scope?.querySelectorAll(s);
      if (hits?.length !== 1) return null;
      el = hits[0];
    }
    const r = el!.getBoundingClientRect();
    const roots: ShadowRoot[] = [];
    const visit = (n: ParentNode) => { for (const e of Array.from(n.querySelectorAll('*'))) { const s = e.shadowRoot ?? closed?.get(e); if (s) { roots.push(s); visit(s); } } };
    visit(document);
    try {
      for (const root of roots) for (const m of Array.from(root.querySelectorAll(masks.join(', ')))) {
        const b = m.getBoundingClientRect();
        if (b.width && b.height && b.left < r.right && b.right > r.left && b.top < r.bottom && b.bottom > r.top) return null;
      }
    } catch { return null; } // a mask selector that is not CSS: cannot check, so no crop
    return el;
  }, [selector, masks] as const);
  const el = h.asElement();
  if (!el) await h.dispose();
  return el as ElementHandle | null;
}

/**
 * One masked screenshot for all findings of an observation, named after the first; nothing when there are no findings or no
 * artifactsDir. Fails closed: if masking cannot be applied, no PNG is written and each finding says so.
 */
export async function attachScreenshot(page: Page, findings: Finding[], artifactsDir?: string, maskSelectors?: string[]): Promise<void> {
  if (!findings.length || !artifactsDir) return;
  const path = join(artifactsDir, `${findings[0].id}.png`);
  try {
    const png = await maskedScreenshot(page, { maskSelectors });
    await ownerOnlyDir(artifactsDir);
    await writeFile(path, png, { mode: 0o600 });
  } catch (e) {
    for (const f of findings) f.evidence.push({ kind: 'text', summary: `screenshot withheld (masking or capture failed): ${(e as Error).message.split('\n')[0]}` });
    return;
  }
  for (const f of findings) {
    f.artifacts.push(path);
    f.evidence.push({ kind: 'screenshot', summary: 'page after the action', data: { path } });
  }
}
