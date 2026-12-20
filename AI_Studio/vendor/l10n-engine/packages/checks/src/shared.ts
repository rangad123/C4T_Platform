// Adapted from docusign/pangaea@fb981c0d5211bfc6def0aa7ae9cc95d6931db710:packages/core/src/{types/types.ts,utils/safeFinder.ts,utils/isAnalyzableElement.ts,utils/waitForLayout.ts} (MIT, © 2026 Docusign, Inc.). Modified: Analyzer/strategy classes reduced to a plain Check {id, run(page, ctx)}; safeFinder and the visibility filter are injected into the page as one self-contained script (no bundler, no page reload, no crypto.randomUUID); issues map to @l10n/core findings.
import { readFileSync } from 'node:fs';
import type { Page } from 'playwright';
import { createFinding, type Finding, type NewFinding } from '@l10n/core';

export interface CheckContext {
  application: string;
  locale: string;
  /** Locale the page must declare/behave as; defaults to `locale`. */
  expectedLocale?: string;
  /** Source locale the UI was written in; the predictive-overflow check runs only on pages in this language (defaults to `locale`). */
  baselineLocale?: string;
  /** Legitimate fallback tags for `expectedLocale` (e.g. de-AT → ['de']); a page in one of them is not wrong. Phase 3 P1/P3. */
  fallbackLocales?: string[];
  /** Set when checks run at an extra viewport (e.g. "375x800"); unset = the runner's default viewport. Phase 3 P2. */
  viewport?: string;
  /** Set by runChecks when the checks run inside a child frame (T31): the top page URL, the frame URL and the frame's element prefix. */
  frame?: { page: string; url: string; element: string };
}

export interface Check {
  id: string;
  run(page: Page, ctx: CheckContext): Promise<Finding[]>;
}

/** In-page helpers installed by `installHelpers`; read in page code as `globalThis.__l10nChecks`. */
export interface InPageHelpers {
  /** Unique selector; inside an open shadow root it is "<host selector> >> <selector in the root>" (Playwright pierces open roots).
   *  T119: `cache` (start with an empty Map) is shared by calls while the DOM does not change, so candidate selectors are counted once. */
  sel(el: Element, cache?: Map<Node, Map<string, number>>): string;
  /** Shadow roots of the document, nested ones included: open ones, plus closed ones the trackClosedShadowRoots init script recorded. */
  shadowRoots(): ShadowRoot[];
  /** `from.querySelectorAll(s)`, then the matches inside open shadow roots: appended, so light-DOM order and caps are unchanged. */
  all(s: string, from?: ParentNode): Element[];
  /** A text-node walker over document.body, then over each open shadow root. */
  textWalker(): { nextNode(): Node | null };
  analyzable(el: Element): boolean;
  hasDirectText(el: Element): boolean;
  /** Flat-tree parent: the assigned slot, else `parentElement`, else the host of the shadow root `el` is the top of. */
  parent(el: Element): Element | null;
  /** Nearest inclusive ancestor along `parent()` that matches `s`. */
  closest(el: Element, s: string): Element | null;
  /** Flat-tree parent of a text node: its assigned slot, else `parentElement`, else the host of the shadow root it sits in. */
  textParent(n: Node): Element | null;
  /** Where a truncated element's full text (normalized) is still exposed: the tooltip of the nearest [title], aria-label or aria-describedby; null if nowhere. */
  fullTextSource(el: Element, text: string): 'title' | 'aria-label' | 'aria-describedby' | null;
  waitForLayout(): Promise<void>;
}

/** Build a finding with the fields every check shares. */
export function finding(page: Page, ctx: CheckContext, f: Omit<NewFinding, 'application' | 'locale' | 'page'>): Finding {
  const fr = ctx.frame; // in a child frame: the top page, the frame element path in `element`, the frame URL in evidence
  return createFinding({ application: ctx.application, locale: ctx.locale, page: fr ? fr.page : page.url(), ...(ctx.viewport && { viewport: ctx.viewport }), ...f,
    ...(fr && { element: `${fr.element}${f.element ?? 'html'}`, evidence: [...(f.evidence ?? []), { kind: 'dom', summary: `in frame ${fr.url}`, data: { frameUrl: fr.url } }] }) });
}

/** Coverage finding: content the checks did not (fully) check, with `kind` as the reason. */
export const notChecked = (page: Page, ctx: CheckContext, element: string, kind: string, description: string) => finding(page, ctx, {
  category: 'functional', subcategory: 'not-checked', method: 'deterministic', detector: 'checks/coverage@1', element, fingerprintKey: kind,
  severity: 'info', confidence: 1, description, expected: 'content the checks can enter', actual: kind, evidence: [{ kind: 'dom', summary: description }],
});

// T132: finder is vendored with the T119 speedups (finder.js); its source is inlined into the page script.
const finderSource = readFileSync(new URL('./finder.js', import.meta.url), 'utf8');

// Runs in the page. `finder` and its default `attr` and `className` filters are defined by the vendored finder source concatenated before it.
function defineHelpers(finder: (el: Element, opts?: object) => string, finderAttr: (name: string, value: string) => boolean, finderClassName: (name: string) => boolean) {
  const MIN_DIMENSION_PX = 5;
  const OFF_PAGE_THRESHOLD_PX = 10;
  const helpers = {
    sel(el: Element, cache?: Map<Node, Map<string, number>>): string {
      let host = '';
      try {
        // finder's default id filter rejects author ids with words under 3 letters ("sign-in"); accept any letters-and-hyphens id, still reject digits (generated ids).
        const idName = (id: string) => /^[a-z]+(?:-[a-z]+)*$/i.test(id);
        // T95: finder's attr filter splits the value per capital letter (a 1 MB aria-label took 110-250 ms); a value this long makes no usable selector.
        const attr = (name: string, value: string) => value.length < 1000 && finderAttr(name, value);
        // T115: the class filter splits the same way; tagName accepts all and idName above is one regex.
        const className = (name: string) => name.length < 1000 && finderClassName(name);
        // T134: bounded by path checks, not time, so load cannot change the selector (benchmark/eval pages need at most 32).
        const root = el.getRootNode();
        if (root instanceof ShadowRoot) {
          host = `${helpers.sel(root.host, cache)} >> `;
          return host + finder(el, { maxNumberOfPathChecks: 1000, idName, className, attr, root, cache });
        }
        return finder(el, { maxNumberOfPathChecks: 1000, idName, className, attr, cache });
      } catch {
        return host + (el.tagName?.toLowerCase() ?? 'unknown');
      }
    },
    shadowRoots(): ShadowRoot[] {
      const out: ShadowRoot[] = [];
      // T82: closed roots recorded by the browser package's trackClosedShadowRoots init script, when it ran.
      const closed: WeakMap<Element, ShadowRoot> | undefined = (globalThis as any)[Symbol.for('l10n.closedShadowRoots')];
      const visit = (r: Document | ShadowRoot) => {
        for (const el of Array.from(r.querySelectorAll('*'))) { const s = el.shadowRoot ?? closed?.get(el); if (s) { out.push(s); visit(s); } }
      };
      visit(document);
      return out;
    },
    all(s: string, from: ParentNode = document): Element[] {
      const out = Array.from(from.querySelectorAll(s));
      for (const r of helpers.shadowRoots()) out.push(...Array.from(r.querySelectorAll(s)));
      return out;
    },
    textWalker() {
      const roots: Node[] = [document.body ?? document.documentElement, ...helpers.shadowRoots()];
      let i = 0, w = document.createTreeWalker(roots[0], NodeFilter.SHOW_TEXT);
      return { nextNode(): Node | null {
        for (;;) {
          const n = w.nextNode();
          if (n || ++i >= roots.length) return n;
          w = document.createTreeWalker(roots[i], NodeFilter.SHOW_TEXT);
        }
      } };
    },
    analyzable(el: Element): boolean {
      if (el instanceof SVGElement || el.closest('svg')) return false;
      const s = getComputedStyle(el);
      if (s.display === 'none' || s.visibility === 'hidden' || s.visibility === 'collapse') return false;
      if (parseFloat(s.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      if (r.width < MIN_DIMENSION_PX || r.height < MIN_DIMENSION_PX) return false;
      const top = r.top + scrollY, left = r.left + scrollX;
      const de = document.documentElement;
      return !(top < -OFF_PAGE_THRESHOLD_PX || left < -OFF_PAGE_THRESHOLD_PX ||
        top > de.scrollHeight + OFF_PAGE_THRESHOLD_PX || left > de.scrollWidth + OFF_PAGE_THRESHOLD_PX);
    },
    hasDirectText(el: Element): boolean {
      for (const n of Array.from(el.childNodes)) if (n.nodeType === Node.TEXT_NODE && n.textContent?.trim()) return true;
      return false;
    },
    parent(el: Element): Element | null {
      if (el.assignedSlot) return el.assignedSlot; // flat tree: a slotted element is laid out inside its slot
      if (el.parentElement) return el.parentElement;
      const r = el.getRootNode();
      return r instanceof ShadowRoot ? r.host : null;
    },
    closest(el: Element, s: string): Element | null {
      // Element.closest does not follow slots, so step with parent().
      for (let e: Element | null = el; e; e = helpers.parent(e)) if (e.matches(s)) return e;
      return null;
    },
    textParent(n: Node): Element | null {
      return (n as Text).assignedSlot ?? n.parentElement ?? (n.parentNode instanceof ShadowRoot ? n.parentNode.host : null);
    },
    fullTextSource(el: Element, text: string) {
      const has = (t: string | null | undefined) => !!text && (t ?? '').trim().replace(/\s+/g, ' ').includes(text);
      if (has(helpers.closest(el, '[title]')?.getAttribute('title'))) return 'title' as const; // browsers show the nearest title as the tooltip
      if (has(el.getAttribute('aria-label'))) return 'aria-label' as const;
      const ids = (el.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean);
      if (has(ids.map((id) => document.getElementById(id)?.textContent ?? '').join(' '))) return 'aria-describedby' as const;
      return null;
    },
    waitForLayout(): Promise<void> {
      return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
    },
  };
  // Non-enumerable so page scripts iterating globals don't trip over it.
  Object.defineProperty(globalThis, '__l10nChecks', { value: helpers, configurable: true });
}

const helperScript = `(() => {\n${finderSource}\n;(${defineHelpers.toString()})(finder, attr, className);\n})()`;

/** Inject the helpers into the page's main frame. Uses CDP evaluation, so page CSP does not block it; no reload. */
export async function installHelpers(page: Page): Promise<void> {
  await page.evaluate(helperScript);
}

export const RTL_SCRIPTS = new Set(['Arab', 'Hebr', 'Syrc', 'Thaa', 'Nkoo', 'Adlm', 'Rohg', 'Mand', 'Samr']);

export function isRtlLocale(locale: string): boolean {
  try {
    return RTL_SCRIPTS.has(new Intl.Locale(locale).maximize().script ?? '');
  } catch {
    return false;
  }
}
