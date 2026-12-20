// Adapted from docusign/pangaea@fb981c0d5211bfc6def0aa7ae9cc95d6931db710:packages/core/src/analyzers/collation/{utils.ts,collationAnalyzer.ts,listSortOrderStrategy.ts,selectSortOrderStrategy.ts,tableSortOrderStrategy.ts} (MIT, © 2026 Docusign, Inc.). Modified: three strategy classes merged into one in-page extractor plus Node-side analysis; locale comes from the run's expected locale (an element's own [lang] still wins) instead of html[lang]; issues map to findings; no crypto.randomUUID.
import type { InPageHelpers, Check } from './shared.ts';
import { finding, installHelpers } from './shared.ts';

const DETECTOR = 'checks/collation@1';
export const MIN_ITEM_COUNT = 5;
export const MAX_OUT_OF_ORDER_INDICES = 10;
export const MAX_ORDER_PREVIEW = 5;
export type SortDirection = 'asc' | 'desc';

export function createCollator(locale: string): Intl.Collator {
  return new Intl.Collator(locale, { sensitivity: 'variant', numeric: true, usage: 'sort', ignorePunctuation: false });
}

export function isSorted(items: string[], collator: Intl.Collator, direction: SortDirection): boolean {
  for (let i = 1; i < items.length; i++) {
    const cmp = collator.compare(items[i - 1], items[i]);
    if (direction === 'asc' && cmp > 0) return false;
    if (direction === 'desc' && cmp < 0) return false;
  }
  return true;
}

export function getOutOfOrderIndices(items: string[], collator: Intl.Collator, direction: SortDirection): number[] {
  const sorted = [...items].sort((a, b) => (direction === 'asc' ? 1 : -1) * collator.compare(a, b));
  return items.flatMap((item, i) => (item !== sorted[i] ? [i] : []));
}

/** Matches Array.prototype.sort() (UTF-16 code unit) order. */
export function isDefaultSorted(items: string[], direction: SortDirection): boolean {
  const sorted = [...items].sort();
  if (direction === 'desc') sorted.reverse();
  return items.every((item, i) => item === sorted[i]);
}

/** Flags only sequences sorted by code units but not by the locale collator, so hand-ordered lists stay quiet. */
export function analyzeSortOrderIntent(items: string[], collator: Intl.Collator) {
  if (isSorted(items, collator, 'asc') || isSorted(items, collator, 'desc')) return null;
  const asc = isDefaultSorted(items, 'asc');
  if (!asc && !isDefaultSorted(items, 'desc')) return null;
  const intendedDirection: SortDirection = asc ? 'asc' : 'desc';
  return {
    intendedDirection,
    outOfOrderIndices: getOutOfOrderIndices(items, collator, intendedDirection),
    expectedOrder: [...items].sort((a, b) => (asc ? 1 : -1) * collator.compare(a, b)),
  };
}

interface Candidate { selector: string; kind: 'list' | 'select' | 'table'; lang: string; column?: number; header?: string | null; texts: string[] }

// Runs in the page.
function extractCandidates(minItemCount: number): Candidate[] {
  const H = (globalThis as any).__l10nChecks as InPageHelpers;
  // Widgets whose item order is semantic (navigation, steps, time), checked on the element and its ancestors.
  // Matched inside each word of a class name (split at non-letters and camelCase): `sidenav`, `megamenu`, `TabPanel` are widgets,
  // while `table`, `tabular`, `DataTable` are data (prompt 75/76 audit; the old whole-name substring match skipped Bootstrap `table`).
  const EXCLUDED_CLASS = /nav|menu|breadcrumb|pag(ination|er)|step|timeline|social|footer|header|toolbar|calendar|schedule|tab(?!le|ular)/i;
  // "layout" marks a layout table/list itself; on an ancestor it is just the page-structure wrapper around real content.
  const LAYOUT_CLASS = /^layout$/i;
  // A language picker lists languages in an order of its own (often its endonyms by code): options carrying lang, or a language
  // code whose text is that language's name in English or in itself (a country select with codes like `de` names countries).
  const isLanguage = (o: HTMLOptionElement) => {
    if (o.lang) return true;
    try {
      const code = o.value.replaceAll('_', '-'), text = (o.textContent ?? '').trim().toLowerCase();
      return [new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' }).of(code), new Intl.DisplayNames([code], { type: 'language', fallback: 'none' }).of(code)]
        .some((n) => !!n && !!text && (text.startsWith(n.toLowerCase()) || n.toLowerCase().startsWith(text)));
    } catch { return false; }
  };
  const EXCLUDED_LIST_ROLES = new Set(['navigation', 'menu', 'menubar', 'tablist', 'toolbar', 'tree', 'listbox']);
  const NUMERIC = /^-?\d[\d.,]*([eE][+-]?\d+)?$/;
  const text = (el: Element | undefined) => (el?.textContent ?? '').trim();
  const nonEmpty = (xs: string[]) => xs.filter((t) => t.length > 0);
  const elementLang = (el: Element) => {
    const owner = H.closest(el, '[lang]');
    return owner && owner !== document.documentElement ? owner.getAttribute('lang')!.trim() : '';
  };
  const classMatches = (el: Element, re = EXCLUDED_CLASS) => typeof (el as HTMLElement).className === 'string'
    && (el as HTMLElement).className.split(/[^A-Za-z]+|(?<=[a-z])(?=[A-Z])/).some((w) => re.test(w));
  const out: Candidate[] = [];

  for (const el of H.all('ul, ol, table, select')) {
    try {
      if (!H.analyzable(el)) continue;
      const tag = el.tagName.toLowerCase();
      const role = el.getAttribute('role')?.toLowerCase();
      const base = { selector: H.sel(el), lang: elementLang(el) };

      if (tag === 'ul' || tag === 'ol') {
        if ((role && EXCLUDED_LIST_ROLES.has(role)) || H.closest(el, 'nav')) continue;
        let skip = classMatches(el, LAYOUT_CLASS);
        for (let a: Element | null = el, d = 0; a && d <= 10; a = H.parent(a), d++) if (classMatches(a)) skip = true;
        if (skip) continue;
        const items = Array.from(el.querySelectorAll(':scope > li'));
        if (items.length < minItemCount) continue;
        const textOnly = items.filter((li) => !li.querySelector('img, svg, ul, ol, table, video, canvas, iframe')).length;
        if (textOnly / items.length < 0.8) continue;
        out.push({ ...base, kind: 'list', texts: nonEmpty(items.map(text)) });
      } else if (tag === 'select') {
        // Multi-selects and listboxes often use workflow ordering (pinned/recent).
        if (el.hasAttribute('multiple') || role === 'listbox') continue;
        const options = Array.from(el.querySelectorAll(':scope > option')) as HTMLOptionElement[];
        if (options.filter(isLanguage).length >= 0.8 * options.length) continue;
        out.push({ ...base, kind: 'select', texts: nonEmpty(options.map(text)) });
      } else {
        if (role === 'presentation' || role === 'none' || role === 'grid' || !el.querySelector('thead') || classMatches(el) || classMatches(el, LAYOUT_CLASS)) continue;
        const rows = Array.from(el.querySelectorAll(':scope > tbody > tr')) as HTMLTableRowElement[];
        if (rows.length < minItemCount) continue;
        const headerRows = el.querySelectorAll(':scope > thead > tr') as NodeListOf<HTMLTableRowElement>;
        for (let col = 0; col < (rows[0]?.cells.length ?? 0); col++) {
          const texts = nonEmpty(rows.map((r) => text(r.cells[col])));
          if (texts.filter((t) => !NUMERIC.test(t)).length / texts.length < 0.8) continue;
          let header: string | null = null;
          let mapped = 0;
          for (const cell of Array.from(headerRows[headerRows.length - 1]?.cells ?? [])) {
            const span = cell.colSpan || 1;
            if (col >= mapped && col < mapped + span) { header = text(cell) || null; break; }
            mapped += span;
          }
          out.push({ ...base, kind: 'table', column: col, header, texts });
        }
      }
    } catch {
      // Unusual nodes: skip rather than fail the whole check.
    }
  }
  return out;
}

export const collationCheck: Check = {
  id: 'collation',
  async run(page, ctx) {
    await installHelpers(page);
    const candidates = await page.evaluate(extractCandidates, MIN_ITEM_COUNT);
    const pageLocale = ctx.expectedLocale ?? ctx.locale;
    const findings = [];
    for (const c of candidates) {
      if (c.texts.length < MIN_ITEM_COUNT) continue;
      const locale = c.lang || pageLocale;
      let collator: Intl.Collator;
      try { collator = createCollator(locale); } catch { collator = createCollator(pageLocale); }
      const analysis = analyzeSortOrderIntent(c.texts, collator);
      if (!analysis) continue;
      const what = c.kind === 'table' ? `Table column ${c.header ? `"${c.header}"` : `at index ${c.column}`}` : c.kind === 'list' ? 'List' : 'Select';
      findings.push(finding(page, ctx, {
        category: 'i18n-format', subcategory: `unsorted-${c.kind}`, method: 'deterministic', detector: DETECTOR,
        element: c.selector, fingerprintKey: c.column === undefined ? undefined : `col${c.column}`,
        severity: 'minor', confidence: 0.8,
        description: `${what} with ${c.texts.length} items is sorted by code point, not by "${collator.resolvedOptions().locale}" collation.`,
        expected: analysis.expectedOrder.slice(0, MAX_ORDER_PREVIEW).join(', '),
        actual: c.texts.slice(0, MAX_ORDER_PREVIEW).join(', '),
        evidence: [{ kind: 'text', summary: `out-of-order indices ${analysis.outOfOrderIndices.slice(0, MAX_OUT_OF_ORDER_INDICES).join(',')} (${analysis.intendedDirection})`, data: {
          locale: collator.resolvedOptions().locale, itemCount: c.texts.length, intendedDirection: analysis.intendedDirection,
          outOfOrderIndices: analysis.outOfOrderIndices.slice(0, MAX_OUT_OF_ORDER_INDICES),
          actualOrder: c.texts.slice(0, MAX_ORDER_PREVIEW), expectedOrder: analysis.expectedOrder.slice(0, MAX_ORDER_PREVIEW),
          column: c.column, columnHeader: c.header,
        } }],
        reproduction: ['Collect the item texts in DOM order', `Compare with new Intl.Collator("${locale}", {numeric: true, sensitivity: "variant"}) order`],
      }));
    }
    return findings;
  },
};
