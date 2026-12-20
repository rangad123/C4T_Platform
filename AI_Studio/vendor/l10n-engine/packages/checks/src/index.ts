import type { CDPSession, Frame, Page, Response } from 'playwright';
import { viewportFingerprint, type Finding } from '@l10n/core';
import type { Check, CheckContext } from './shared.ts';
import { finding, installHelpers, notChecked, type InPageHelpers } from './shared.ts';
import { pageLanguageCheck } from './language.ts';
import { collationCheck } from './collation.ts';
import { rtlCheck } from './rtl.ts';
import { overflowCheck, horizontalScrollCheck } from './overflow.ts';
import { overlapCheck } from './overlap.ts';
import { predictiveOverflowCheck } from './expansion.ts';
import { localeFormatCheck } from './format.ts';
import { textLeakCheck } from './leak.ts';
import { pseudoHardcodedCheck } from './pseudo.ts';
import { mojibakeCheck } from './mojibake.ts';
import { missingGlyphCheck } from './glyph.ts';
import { layoutDiffCheck } from './layout-diff.ts';

export type { Check, CheckContext } from './shared.ts';
export { installHelpers, type InPageHelpers } from './shared.ts';
export { pageLanguageCheck, invalidLangReason } from './language.ts';
export { collationCheck, analyzeSortOrderIntent, createCollator } from './collation.ts';
export { rtlCheck } from './rtl.ts';
export { overflowCheck, overflowSeverity, horizontalScrollCheck } from './overflow.ts';
export { overlapCheck } from './overlap.ts';
export { predictiveOverflowCheck } from './expansion.ts';
export { localeFormatCheck, compareFormats, compareMarkup, parseDatetime, normalizeFormatText, formatSeverity, type FormatMismatch, type FormatKind, type FormatCheckContext, type MarkupValue } from './format.ts';

export const allChecks: Check[] = [pageLanguageCheck, collationCheck, rtlCheck, overflowCheck, predictiveOverflowCheck];
/** Opt-in checks (Phase 3): never run by default, so the frozen Stage 1 output stays identical; select them by id via ctx.checks. */
export { textLeakCheck, findLeaks, type LeakKind, type LeakContext } from './leak.ts';
export { pseudoHardcodedCheck } from './pseudo.ts';
export { mojibakeCheck, findMojibake, MOJIBAKE_CANDIDATE } from './mojibake.ts';
export { missingGlyphCheck, collectMissingGlyphs, type GlyphFacts } from './glyph.ts';
export { layoutDiffCheck, captureLayout, compareLayouts, type Layout, type LayoutBox } from './layout-diff.ts';
export const extraChecks: Check[] = [localeFormatCheck, overlapCheck, horizontalScrollCheck, textLeakCheck, pseudoHardcodedCheck, missingGlyphCheck, layoutDiffCheck, mojibakeCheck];
const known = () => [...allChecks, ...extraChecks];
// shortcut: no frame limit existed to reuse, so a fixed round cap stops a page that adds a frame every round; raise it if real pages nest deeper.
const MAX_LATE_ROUNDS = 5;
// T140: total late frames checked per runChecks; the rest are reported as not checked. shortcut: fixed; raise it if real pages need more.
const MAX_LATE_FRAMES = 20;

/**
 * Run checks one after another (the predictive and RTL checks mutate the DOM temporarily, so never in parallel).
 * A check that throws does not stop the others; it yields an info finding with the error.
 */
export async function runChecks(page: Page, ctx: CheckContext & { checks?: string[] }): Promise<Finding[]> {
  const unknown = ctx.checks?.filter((id) => !known().some((c) => c.id === id)) ?? [];
  if (unknown.length) throw new Error(`Unknown check id(s): ${unknown.join(', ')}`);
  const selected = ctx.checks ? known().filter((c) => ctx.checks!.includes(c.id)) : allChecks;
  const frames = await childFrames(page);
  // T98: before the checks, so the closed roots it records (declarative ones too) are checked.
  const closed = await closedShadowHosts(page, frames.filter((t) => t.checked));
  const out = await runIn(page, ctx, selected);
  // T31: appended after the main document, so its findings and their order are unchanged.
  const inFrames = async (list: typeof frames) => {
    for (const t of list) {
      if (t.checked) out.push(...await runIn(t.frame as unknown as Page, { ...ctx, frame: { page: page.url(), url: t.frame.url(), element: t.element } }, selected));
      else out.push(notChecked(page, ctx, t.iframe, 'cross-origin-frame', `The frame ${t.frame.url()} is cross-origin, so its content was not checked.`));
    }
  };
  await inFrames(frames);
  // T102/T121: frames the page added while the checks ran are checked once each, last; repeated while new ones appear.
  const seen = new Set(frames.map((t) => t.frame)), unseen = async () => (await childFrames(page)).filter((t) => !seen.has(t.frame));
  let left = await unseen();
  for (let round = 0, budget = MAX_LATE_FRAMES; left.length && round < MAX_LATE_ROUNDS && budget > 0; round++) {
    const late = left.slice(0, budget), lateChecked = late.filter((t) => t.checked);
    budget -= late.length;
    for (const t of late) seen.add(t.frame);
    // T114: their closed roots too (the read covers the whole page; only hosts inside a late frame are new).
    if (lateChecked.length) closed.push(...(await closedShadowHosts(page, lateChecked)).filter((h) => lateChecked.some((t) => h.startsWith(t.element))));
    await inFrames(late);
    left = await unseen();
  }
  // T140: frames still left after the round or frame cap are reported; a frame inside one of them is covered by its report.
  for (const t of left) if (!left.some((p) => t.iframe.startsWith(p.element)))
    out.push(notChecked(page, ctx, t.iframe, 'late-frame-limit', `The frame ${t.frame.url()} was added late, past the late-frame limit, so its content was not checked.`));
  for (const host of closed) out.push(notChecked(page, ctx, host, 'closed-shadow-root', `${host} has a closed shadow root, so its content was not checked.`));
  return out;
}

// `target` is the page or a child Frame: checks use only evaluate() and url() (see finding()), which both have.
async function runIn(target: Page, ctx: CheckContext, selected: Check[]): Promise<Finding[]> {
  const out: Finding[] = [];
  for (const check of selected) {
    try {
      out.push(...(await check.run(target, ctx)));
    } catch (err) {
      out.push(finding(target, ctx, {
        category: 'functional', subcategory: 'check-error', method: 'deterministic', detector: `checks/${check.id}@1`,
        severity: 'info', confidence: 1, description: `Check "${check.id}" failed to run: ${(err as Error).message}`,
        expected: 'check completes', actual: 'check threw', fingerprintKey: check.id,
        evidence: [{ kind: 'text', summary: String((err as Error).stack ?? err) }],
      }));
    }
  }
  return out;
}

const originOf = (f: Frame): string => {
  const p = f.parentFrame();
  if (p && /^about:/.test(f.url())) return originOf(p); // about:blank and srcdoc frames inherit their creator's origin
  try { return new URL(f.url()).origin; } catch { return 'null'; }
};

/**
 * Visible child frames, nested ones included: `iframe` is the frame element's selector path, `element` the Playwright prefix for
 * elements inside it ("<iframe> >> internal:control=enter-frame >> ").
 * Only frames of the page's own origin are checked: the page itself is in scope, and every frame load already passed the network guard.
 * A frame inside a frame that is not checked is not listed (its parent is already reported).
 */
export async function childFrames(page: Page): Promise<{ frame: Frame; iframe: string; element: string; checked: boolean }[]> {
  const top = originOf(page.mainFrame()), out: { frame: Frame; iframe: string; element: string; checked: boolean }[] = [];
  const walk = async (parent: Frame, prefix: string) => {
    for (const frame of parent.childFrames()) {
      const el = await frame.frameElement().catch(() => null);
      if (!el) continue;
      try {
        if (!(await el.isVisible())) continue; // hidden or 0x0 (tracking) frames show the user nothing
        await installHelpers(parent as unknown as Page);
        const sel: string = await parent.evaluate((e) => ((globalThis as any).__l10nChecks as InPageHelpers).sel(e as Element), el);
        const t = { frame, iframe: prefix + sel, element: `${prefix}${sel} >> internal:control=enter-frame >> `, checked: originOf(frame) === top };
        out.push(t);
        if (t.checked) await walk(frame, t.element);
      } catch { /* frame detached or navigated meanwhile */ } finally { await el.dispose().catch(() => {}); }
    }
  };
  await walk(page.mainFrame(), '');
  return out;
}

/**
 * Hosts of closed shadow roots in the page and its checked same-origin frames. Page script cannot see closed roots, so this
 * reads the DOM tree over CDP (pierce). When the trackClosedShadowRoots store exists, each closed root not yet in it (T98:
 * declarative <template shadowrootmode="closed"> roots skip attachShadow) is added, so the checks enter it; otherwise the
 * host is named with the in-page sel() helper and reported as not checked.
 * Outside Chromium (no CDP) only the roots trackClosedShadowRoots records are checked (T130); T139: declaredClosedHosts reports the rest.
 * T103: the read runs on every call, as a closed root can sit on div, span, body and the other built-ins as well as custom
 * elements, and page script has no cheap, correct test for one. Measured: ~20 ms per call on the benchmark pages (~140 nodes;
 * mostly the CDP session), ~150 ms at 20k nodes.
 * T110: the session is opened once per page and reused; a failed read on a reused session drops it and retries once on a new one.
 */
async function closedShadowHosts(page: Page, frames: { frame: Frame; element: string }[]): Promise<string[]> {
  for (const f of [page.mainFrame(), ...frames.map((t) => t.frame)]) await installHelpers(f as unknown as Page).catch(() => {}); // name() uses sel()
  const browser = page.context().browser();
  if (browser && browser.browserType().name() !== 'chromium') return declaredClosedHosts([{ frame: page.mainFrame(), element: '' }, ...frames]);
  type Node = { backendNodeId: number; children?: Node[]; shadowRoots?: (Node & { shadowRootType?: string })[]; contentDocument?: Node & { documentURL?: string } };
  const top = originOf(page.mainFrame());
  let s: CDPSession | undefined;
  const reused = sessions.has(page);
  try {
    s = await cdpSession(page);
    const { root } = await s.send('DOM.getDocument', { depth: -1, pierce: true }) as { root: Node };
    // With a root: records it in the host's store and returns null (or the host's name when there is no store).
    const name = async (backendNodeId: number, root?: number): Promise<string | null> => {
      const { object } = await s!.send('DOM.resolveNode', { backendNodeId, objectGroup: 'l10n' });
      const r = await s!.send('Runtime.callFunctionOn', { objectId: object.objectId, returnByValue: true,
        arguments: [root === undefined ? {} : { objectId: (await s!.send('DOM.resolveNode', { backendNodeId: root, objectGroup: 'l10n' })).object.objectId }],
        functionDeclaration: 'function (r) { const m = globalThis[Symbol.for("l10n.closedShadowRoots")]; if (r && m) { m.set(this, r); return null; } const H = globalThis.__l10nChecks; return H ? H.sel(this) : this.localName; }' });
      return r.result.value === null ? null : String(r.result.value);
    };
    const out: string[] = [];
    const walk = async (n: Node, prefix: string): Promise<void> => {
      if (out.length >= 20) return;
      const entered: Node[] = [];
      for (const r of n.shadowRoots ?? []) {
        if (r.shadowRootType === 'open') entered.push(r);
        else if (r.shadowRootType === 'closed') { const host = await name(n.backendNodeId, r.backendNodeId); if (host) out.push(prefix + host); else entered.push(r); }
      }
      for (const c of [...(n.children ?? []), ...entered]) await walk(c, prefix);
      const doc = n.contentDocument;
      // Same frames as childFrames(): cross-origin documents are reported as frames, not entered.
      if (doc && (() => { try { return new URL(doc.documentURL ?? '').origin === top || /^about:/.test(doc.documentURL ?? ''); } catch { return false; } })())
        await walk(doc, `${prefix}${await name(n.backendNodeId)} >> internal:control=enter-frame >> `);
    };
    await walk(root, '');
    return out;
  } catch {
    sessions.delete(page);
    void s?.detach().catch(() => {});
    return reused && !page.isClosed() ? await closedShadowHosts(page, frames) : [];
  } finally {
    // The session stays open: release what this read holds, and stop the DOM agent tracking the tree until the next read.
    await s?.send('Runtime.releaseObjectGroup', { objectGroup: 'l10n' }).catch(() => {});
    await s?.send('DOM.disable').catch(() => {});
  }
}

/**
 * T139 (no CDP): hosts of the closed roots that each frame's document response declares (<template shadowrootmode="closed">;
 * launch.ts keeps the response on its Frame) and that trackClosedShadowRoots did not record. The page cannot see these roots, so
 * the response is parsed inertly (DOMParser keeps declarative templates as templates) and its elements paired with the live ones
 * by position; where the live tree no longer matches, the nearest paired ancestor is named instead, so a root is never dropped.
 * shortcut: roots a script adds (setHTMLUnsafe, srcdoc, document.write) are not seen; read those too if a page is found using them.
 */
async function declaredClosedHosts(frames: { frame: Frame; element: string }[]): Promise<string[]> {
  const out: string[] = [];
  for (const { frame, element } of frames) {
    const html = await ((frame as any)[Symbol.for('l10n.documentResponse')] as Response | undefined)?.text().catch(() => '') ?? '';
    if (!/shadowrootmode\s*=\s*["']?closed/i.test(html)) continue;
    const hosts: string[] = await frame.evaluate((html) => {
      const m = (globalThis as any)[Symbol.for('l10n.closedShadowRoots')] as WeakMap<Element, ShadowRoot> | undefined, H = (globalThis as any).__l10nChecks as InPageHelpers;
      const mode = (e: Element) => e.localName === 'template' ? e.getAttribute('shadowrootmode')?.toLowerCase() : undefined, found: string[] = [];
      // `host` is the element a declarative template under `parsed` attaches to (null at the document), and the one named on a mismatch.
      const walk = (parsed: ParentNode, live: ParentNode, host: Element | null) => {
        const kids = [...parsed.children].filter((e) => !mode(e)), lk = [...live.children];
        for (const t of parsed.children) {
          const md = host && mode(t), r = md === 'open' ? host!.shadowRoot : md === 'closed' ? m?.get(host!) : null;
          if (r) walk((t as HTMLTemplateElement).content, r, host);
          else if (md === 'closed') found.push(H.sel(host!));
        }
        kids.forEach((p, i) => {
          if (lk[i]?.localName === p.localName) walk(p, lk[i], lk[i]);
          else if (/shadowrootmode\s*=\s*["']?closed/i.test(p.outerHTML)) found.push(H.sel(host ?? document.documentElement));
        });
      };
      walk(new DOMParser().parseFromString(html, 'text/html'), document, null);
      return [...new Set(found)];
    }, html).catch(() => []);
    out.push(...hosts.map((h) => element + h));
  }
  return out.slice(0, 20);
}

const sessions = new WeakMap<Page, Promise<CDPSession>>();
function cdpSession(page: Page): Promise<CDPSession> {
  let s = sessions.get(page);
  if (!s) sessions.set(page, s = page.context().newCDPSession(page)); // a closed page's session ends with it; the entry goes with the Page
  return s;
}

/** Checks whose result depends on the viewport width; only these run again at extra viewports. */
export const VIEWPORT_SENSITIVE = ['rtl', 'overflow', 'overlap', 'predictive-overflow', 'horizontal-scroll'];

/**
 * runChecks at the page's current viewport, then again at each extra viewport on the same loaded page (resize only: no
 * reload, navigation or screenshot). Extra-width runs use only the selected viewport-sensitive checks and label their
 * findings with `viewport`; one that the default viewport already reported is dropped and noted in that finding's evidence.
 * The original size is restored in finally. Resize handlers of the page run, as they would for a user.
 */
export async function runChecksAtViewports(page: Page, ctx: CheckContext & { checks?: string[] }, viewports: { width: number; height: number }[]): Promise<Finding[]> {
  const original = page.viewportSize();
  if (!original) throw new Error('runChecksAtViewports needs a fixed viewport (context created with viewport: null)');
  const out = await runChecks(page, ctx);
  const byFp = new Map(out.map((f) => [f.fingerprint, f]));
  const checks = (ctx.checks ?? allChecks.map((c) => c.id)).filter((id) => VIEWPORT_SENSITIVE.includes(id));
  const settle = async () => {
    await installHelpers(page);
    await page.evaluate(async () => { await document.fonts.ready; await ((globalThis as any).__l10nChecks as InPageHelpers).waitForLayout(); });
  };
  try {
    for (const size of viewports) {
      const viewport = `${size.width}x${size.height}`;
      await page.setViewportSize(size);
      await settle();
      const desktop = new Map([...byFp].map(([fp, f]) => [viewportFingerprint(fp, viewport), f]));
      for (const f of await runChecks(page, { ...ctx, viewport, checks })) {
        const same = desktop.get(f.fingerprint);
        if (same) same.evidence.push({ kind: 'measurement', summary: `also at ${viewport}: ${f.actual}` });
        else out.push(f);
      }
    }
  } finally {
    await page.setViewportSize(original);
    await settle();
  }
  return out;
}
