// explorer/locale-format: dates, times, numbers and prices on a target-locale state shown in the baseline locale's
// convention, judged against the structurally matching baseline-locale snapshot (Phase 3 P1). Pure: no browser.
import { createFinding, type Finding } from '@l10n/core';
import { compareFormats, formatSeverity, type FormatMismatch } from '@l10n/checks';
import { urlLocale } from './observers.ts';
import { routeKey, type PageSnapshot } from './state.ts';

export interface LocaleFormatContext {
  application: string; baselineLocale: string;
  /** Legitimate fallback locales of after.locale (e.g. de-AT → ['de']); their conventions are accepted too. */
  fallbacks?: string[];
  /** Finding page; defaults to after.url (pass observers' pageOf(after.url, typed) to match the other detectors). */
  page?: string;
}

const primary = (l: string) => l.toLowerCase().split(/[-_]/)[0];
const norm = (s: string) => s.normalize('NFC').replace(/\s+/g, ' ').trim();
const MAX_OCCURRENCES = 20;
// H.sel (finder) returns a selector only after checking it matches exactly one element; on failure it falls back to the
// bare tag name. So a selector locates the element only if it is not a bare tag and occurs once in both snapshots.
const BARE_TAG = /^[a-z][a-z0-9-]*$/i;
const counts = (s: PageSnapshot) => {
  const m = new Map<string, number>();
  for (const t of s.texts ?? []) m.set(t.selector, (m.get(t.selector) ?? 0) + 1);
  return m;
};
type Occurrence = { selector: string; baseText: string; text: string; m: FormatMismatch };
/** The violated rule: expected locale, wrong convention and the exact Intl options it matched (fraction digits are the value's). */
const rule = (m: FormatMismatch) => {
  const { minimumFractionDigits: _min, maximumFractionDigits: _max, ...o } = m.options as Intl.NumberFormatOptions;
  return `${m.kind}|${m.expectedLocale}|${m.actualConvention}|${JSON.stringify(o)}`;
};

/**
 * One finding per (state, kind, element) when the element is reliably located (up to 20 elements per kind), with all its
 * values; the remaining values (ambiguous selectors, overflow) form one page-level finding per (state, kind), with no
 * element. Shared cause (M1 group): on one route and locale, values rendered in the same wrong convention with the same
 * Intl options for the same expected locale (one formatter configuration); a finding whose values differ is not grouped.
 */
export function observeLocaleFormats(after: PageSnapshot, baseline: PageSnapshot, ctx: LocaleFormatContext): Finding[] {
  const base = baseline.locale;
  if (after.locale.toLowerCase() === base.toLowerCase()) return [];
  // A target page visibly in the baseline language is untranslated-rendered-text's case, not a format defect.
  const shown = urlLocale(after.url) ?? after.lang;
  if (shown && primary(shown) === primary(ctx.baselineLocale) && primary(after.locale) !== primary(ctx.baselineLocale)) return [];

  const chain = [after.locale, ...(ctx.fallbacks ?? [])];
  const byKind = new Map<string, Occurrence[]>();
  const nth = new Map<string, number>();
  const baseBy = new Map<string, string[]>();
  for (const t of baseline.texts ?? []) baseBy.set(t.selector, [...(baseBy.get(t.selector) ?? []), t.text]);
  for (const t of after.texts ?? []) {
    const i = nth.get(t.selector) ?? 0;
    nth.set(t.selector, i + 1);
    const b = baseBy.get(t.selector)?.[i];
    if (b === undefined) continue;
    // Text with letters identical to the baseline is untranslated-rendered-text's job; letterless text ("1/15/2024") is not.
    if (norm(b) === norm(t.text) && (t.text.match(/\p{L}/gu)?.length ?? 0) >= 2) continue;
    if (t.lang && primary(t.lang) !== primary(after.locale)) continue; // explicit markup: declared another language
    for (const m of compareFormats({ text: b, locale: base }, { text: t.text, locales: chain })) {
      byKind.set(m.kind, [...(byKind.get(m.kind) ?? []), { selector: t.selector, baseText: b, text: t.text, m }]);
    }
  }

  const [ac, bc] = [counts(after), counts(baseline)];
  const located = (s: string) => !BARE_TAG.test(s) && ac.get(s) === 1 && bc.get(s) === 1;
  const make = (kind: string, occ: Occurrence[], element?: string) => {
    const [first] = occ;
    const severity = occ.some((o) => formatSeverity(o.m.kind, o.m.expectedLocale, o.m.actualConvention) === 'major') ? 'major' : 'minor';
    const sameLanguage = primary(first.m.expectedLocale) === primary(first.m.actualConvention);
    const list = occ.slice(0, 3).map((o) => `"${o.m.actual}" (expected "${o.m.expected}")`).join(', ');
    const rules = new Set(occ.map((o) => rule(o.m)));
    const groupKey = rules.size === 1 ? `${routeKey(ctx.page ?? after.url, after.locale)}|${after.locale}|${[...rules][0]}` : undefined;
    return createFinding({
      ...(groupKey && { groupKey }),
      application: ctx.application, category: 'i18n-format', subcategory: `${kind}-format`, method: 'deterministic',
      detector: 'explorer/locale-format@1', locale: after.locale, page: ctx.page ?? after.url, severity, ...(element && { element }),
      confidence: kind === 'number' || sameLanguage ? 0.6 : 0.8, fingerprintKey: `${base}→${after.locale}`,
      description: `${occ.length} ${kind} value(s) ${element ? `in ${element}` : `on this ${after.locale} page`} use the ${base} convention: ${list}${occ.length > 3 ? ', …' : ''}.`,
      expected: `"${first.m.expected}" (${first.m.expectedLocale})`, actual: `"${first.m.actual}" (${first.m.actualConvention} convention)`,
      evidence: occ.slice(0, MAX_OCCURRENCES).map((o) => ({
        kind: 'text' as const, summary: `${o.selector}: expected "${o.m.expected}" (${o.m.expectedLocale}), actual "${o.m.actual}" (${o.m.actualConvention} convention)`,
        data: { selector: o.selector, located: o.selector === element, baseline: { locale: base, text: o.baseText, token: o.m.baseToken, options: o.m.options },
          target: { locale: after.locale, locales: chain, text: o.text }, value: o.m.value, expected: o.m.expected, actual: o.m.actual, accepted: o.m.accepted },
      })),
    });
  };
  return [...byKind].flatMap(([kind, occ]) => {
    const els = new Map<string, Occurrence[]>();
    const rest: Occurrence[] = [];
    for (const o of occ) {
      if (located(o.selector) && (els.has(o.selector) || els.size < MAX_OCCURRENCES)) els.set(o.selector, [...(els.get(o.selector) ?? []), o]);
      else rest.push(o);
    }
    // The page-level finding keeps the Phase 3 identity (no element), so its fingerprint is unchanged.
    return [...[...els].map(([el, list]) => make(kind, list, el)), ...(rest.length ? [make(kind, rest)] : [])];
  });
}
