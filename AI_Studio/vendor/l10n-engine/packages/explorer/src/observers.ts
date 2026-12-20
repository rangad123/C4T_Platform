// Observers: runChecks on each new state, plus explorer/* detectors that need an action history or a cross-locale pair
// (EXPLORATION_DESIGN.md "Observers"). Every detector is conservative: it fires only on a clear before/after signal.
import type { Page } from 'playwright';
import { createFinding, fingerprint, type Category, type Evidence, type Finding, type Severity } from '@l10n/core';
import { runChecks } from '@l10n/checks';
import type { Action } from './actions.ts';
import { routeKey, type PageSnapshot, type UiElement } from './state.ts';
import { observeLocaleFormats } from './format-observer.ts';
import type { ExecResult } from './executor.ts';
import { REDACTED } from './executor.ts';
import { attachScreenshot, codePoints, toReproduction } from './evidence.ts';

export interface Observation {
  before?: PageSnapshot; after: PageSnapshot; action?: Action; exec?: ExecResult;
  /** Every action from the fresh context up to and including `action`. */
  trace: Action[];
  /** Phase 4 T15: the shortest known path to the same transition (state graph); replay tries it first, `trace` is the fallback. */
  shortTrace?: Action[];
  /** Locale the user selected earlier in the flow. */
  chosenLocale?: string;
  /** Same routeKey in baselineLocale, if seen (for a post-submit state, preferably the base-locale state after the same submit). */
  baseline?: PageSnapshot;
  /** Same routeKey in the other explored target locales, if seen (weak-hint "identical in every locale"). */
  peers?: PageSnapshot[];
  newState: boolean;
  /** Set on the first state of a regional-locale probe: the locale the fresh browser context asked the site for. */
  requestedLocale?: string;
}

export interface ObserveContext {
  application: string; baselineLocale: string; artifactsDir?: string; maskSelectors?: string[]; startUrl: string; contextLocale: string;
  /** Texts that may legitimately stay untranslated (normalized exact match). */
  allowlist?: string[];
  /** Configured locales and per-locale legitimate fallbacks, for locale-negotiation. */
  locales?: string[];
  localeFallbacks?: Record<string, string[]>;
  /** Check ids for runChecks on new states (default: allChecks); add opt-in ids such as 'locale-format'. */
  checks?: string[];
  /** Rendered text -> resource keys (structurally @l10n/resources' RenderIndex). Adds untranslated hits; never removes one. */
  resources?: { classify(baselineLocale: string, locale: string, text: string): { keys: string[]; classification: 'missing' | 'stale' | 'hard-coded' } | undefined };
  /** Opt-in (D13): report baseline-locale text no resource renders as translation/hard-coded-candidate. */
  reportUnmapped?: boolean;
  /** Phase 4 T12: passed to runChecks (text-leak): true when a resource message renders `text` literally. */
  literalText?: (locale: string, text: string) => boolean;
  /** Phase 4 T19: findings from a new state's visible texts and inline full texts (T42) (structurally @l10n/resources' PluralIndex.check). */
  textChecks?: (input: { application: string; locale: string; page: string; texts: { selector?: string; text: string }[] }) => Finding[];
}

/**
 * How a site resolved a browser asking for `requested` to the shown locale: 'wrong' (another language or script, e.g. zh-TW
 * served zh-Hans), 'region' (same language and script, another region, both configured: D14), or null (legitimate: a fit,
 * a configured fallback, or a language the app does not have, where the default is fine).
 */
export function negotiationVerdict(requested: string, shown: string, locales: string[], fallbacks: string[] = []): 'wrong' | 'region' | null {
  try {
    const canon = (t: string) => Intl.getCanonicalLocales(t)[0];
    const s = canon(shown);
    // A fallback also covers a more specific shown tag ('en' covers 'en-US').
    if (fallbacks.some((f) => s === canon(f) || s.startsWith(canon(f) + '-'))) return null;
    const R = new Intl.Locale(requested), S = new Intl.Locale(shown);
    if (!locales.some((l) => new Intl.Locale(l).language === R.language)) return null;
    if (R.language !== S.language || R.maximize().script !== S.maximize().script) return 'wrong';
    const configured = (t: string) => locales.some((l) => canon(l) === canon(t));
    return S.region && R.region && S.region !== R.region && configured(requested) && configured(shown) ? 'region' : null;
  } catch {
    return null; // unparseable tag: no claim
  }
}

const texts = (s?: PageSnapshot) => s?.texts ?? [];
// Text that is only JavaScript's default object stringification ("[object HTMLDetailsElement],[object …]"): a rendering bug,
// not a source string, so not untranslated text (prompt 46: the eval SPA's /help in every locale).
const OBJECT_STRING = /^\[object [A-Z][A-Za-z]{0,60}\](?:, ?\[object [A-Z][A-Za-z]{0,60}\]){0,50}$/;
const localeLinks = (s?: PageSnapshot) => s?.localeLinks ?? [];

const norm = (s: string) => s.normalize('NFC').replace(/\s+/g, ' ').trim();
const primary = (l: string) => l.toLowerCase().split(/[-_]/)[0];
const LANGS = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' });

/** A two-letter language tag (optionally with a subtag) that ICU knows, else null. Rejects "us", "v1", "api". */
function asLocale(v: string | null | undefined): string | null {
  if (!v || !/^[a-z]{2}(?:[-_][a-z0-9]{2,8})?$/i.test(v)) return null;
  try {
    return LANGS.of(primary(v)) ? v : null;
  } catch {
    return null;
  }
}

/** Locale named by the URL: first path segment, or a lang/locale/hl/lng/language query value. */
export function urlLocale(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const seg = asLocale(u.pathname.split('/')[1]);
  if (seg) return seg;
  for (const k of ['lang', 'locale', 'hl', 'lng', 'language']) {
    const v = asLocale(u.searchParams.get(k));
    if (v) return v;
  }
  return null;
}

/** URL locale wins (the app's own routing); html[lang] otherwise. A wrong static lang alone is page-language's finding. */
const shownLocale = (s: PageSnapshot) => urlLocale(s.url) ?? asLocale(s.lang);
const differs = (a: string | null, b: string) => !!a && primary(a) !== primary(b);
function hrefLocale(href: string | undefined, base: string): string | null {
  try {
    return href ? urlLocale(new URL(href, base).href) : null;
  } catch {
    return null;
  }
}

type Fill = Extract<Action, { kind: 'fill' }>;
const fillsIn = (trace: Action[]) => trace.filter((a): a is Fill => a.kind === 'fill');

/** Fills since the last navigation-like action before the current (last) action. */
function lastFills(trace: Action[]): Fill[] {
  const out: Fill[] = [];
  for (let i = trace.length - 2; i >= 0; i--) {
    const a = trace[i];
    if (a.kind === 'fill') out.unshift(a);
    else if (a.kind !== 'click') break;
  }
  return out;
}

/** State URL without query values the user typed, so input variants do not fork the fingerprint. */
function pageOf(url: string, typed: string[]): string {
  try {
    const u = new URL(url);
    for (const [k, v] of [...u.searchParams]) if (v.trim() && typed.includes(v)) u.searchParams.delete(k);
    return u.toString();
  } catch {
    return url;
  }
}

function isSubmit(a: Action | undefined, el: UiElement | undefined): boolean {
  if (a?.kind === 'submit') return true;
  if (a?.kind !== 'click' || !el?.formId) return false;
  return el.inputType === 'submit' || el.inputType === 'image' || (el.tag.toLowerCase() === 'button' && (el.inputType ?? 'submit') === 'submit');
}

async function readValues(page: Page, selectors: string[]): Promise<Record<string, string | null>> {
  if (!selectors.length) return {};
  try {
    return await page.evaluate((sels) => Object.fromEntries(sels.map((s) => {
      let el: Element | null = null;
      try {
        el = document.querySelector(s);
      } catch { /* invalid selector */ }
      return [s, el && 'value' in el ? String((el as HTMLInputElement).value) : null];
    })), selectors);
  } catch {
    return {}; // page closed or navigating: no values, no finding
  }
}

interface Draft {
  category: Category; severity: Severity; confidence: number; description: string; expected: string; actual: string;
  element?: string; fingerprintKey?: string; groupKey?: string; locale?: string; evidence: Evidence[];
  /** Defaults to the state URL; a finding on a clicked element names the page that holds the element. */
  page?: string;
}

/** untranslated-rendered-text findings already returned in this run (one ObserveContext per explore context), by fingerprint. */
const firstSeen = new WeakMap<ObserveContext, Map<string, Finding>>();

export async function observe(page: Page, obs: Observation, ctx: ObserveContext): Promise<Finding[]> {
  const { before, after, action: a, exec } = obs;
  const out: Finding[] = obs.newState
    ? await runChecks(page, { application: ctx.application, locale: after.locale, expectedLocale: after.locale, baselineLocale: ctx.baselineLocale,
      fallbackLocales: ctx.localeFallbacks?.[after.locale], ...(ctx.checks && { checks: ctx.checks }), ...(ctx.literalText && { literalText: ctx.literalText }) })
    : [];
  const typed = fillsIn(obs.trace).map((f) => f.value);
  if (obs.newState && ctx.textChecks) out.push(...ctx.textChecks({ application: ctx.application, locale: after.locale, page: pageOf(after.url, typed), texts: [...texts(after), ...(after.inlineTexts ?? [])] }));
  const elOf = (id: string) => before?.elements.find((e) => e.id === id) ?? after.elements.find((e) => e.id === id);
  const add = (name: string, d: Draft) => out.push(createFinding({
    application: ctx.application, subcategory: name, method: 'deterministic', detector: `explorer/${name}@1`,
    page: pageOf(after.url, typed), ...d, locale: d.locale ?? after.locale,
  }));
  const clicked = a?.kind === 'click' ? elOf(a.elementId) : undefined;

  // locale-not-persisted: the locale the user was in (before.locale: the explorer's label, i.e. the URL locale or the
  // chosen/context locale) was shown before a reload / in-app navigation and is gone after it. obs.chosenLocale is not
  // used: it is only updated by switch-locale, so it goes stale when the user picks a language with the app's own links.
  if (before && a) {
    const want = before.locale;
    const moved = a.kind === 'reload' || a.kind === 'navigate' ||
      (a.kind === 'click' && (exec?.navigated || before.url !== after.url));
    // Following a link to another locale is the user choosing again, not a persistence bug.
    const target = a.kind === 'navigate' ? urlLocale(a.url)
      : clicked ? localeLinks(before).find((l) => l.selector === clicked.selector)?.locale ?? hrefLocale(clicked.href, before.url)
      : null;
    const was = shownLocale(before), now = shownLocale(after);
    if (moved && exec?.ok !== false && !differs(target, want) && was && !differs(was, want) && differs(now, want)) {
      add('locale-not-persisted', {
        category: 'functional', severity: 'major', confidence: 0.7, element: clicked?.selector, fingerprintKey: `${a.kind}:${want}`, locale: want,
        // A navigate is reported at the URL the user opened (the redirect target is the symptom); a click/reload at the page it ran on.
        page: pageOf(a.kind === 'navigate' ? a.url : before.url, typed),
        description: `The locale ${want} was not kept after ${a.kind === 'reload' ? 'a reload' : 'navigating'}; the page is now in ${now}.`,
        expected: `page stays in ${want}`, actual: `page in ${now}`,
        evidence: [{ kind: 'dom', summary: `locale ${was} → ${now}`, data: { before: { url: before.url, lang: before.lang }, after: { url: after.url, lang: after.lang } } }],
      });
    }
  }

  // broken-locale-route: a locale switch or localized link fails (HTTP ≥ 400) or lands in another locale.
  const link = clicked && localeLinks(before).find((l) => l.selector === clicked.selector);
  const target = a?.kind === 'switch-locale' ? a.locale : link?.locale;
  if (target && exec?.ok !== false) {
    const now = shownLocale(after);
    const from = before?.locale ?? '?';
    const common = { category: 'functional' as const, element: link?.selector, fingerprintKey: `switch:${from}→${target}`, locale: target,
      ...(link && before && { page: pageOf(before.url, typed) }) };
    if ((exec?.status ?? 0) >= 400) {
      add('broken-locale-route', {
        ...common, severity: 'major', confidence: 0.9,
        description: `Switching to ${target} returned HTTP ${exec!.status}.`, expected: 'a page in the target locale', actual: `HTTP ${exec!.status}`,
        evidence: [{ kind: 'http', summary: `HTTP ${exec!.status} at ${after.url}`, data: { before: before?.url, after: after.url, status: exec!.status } }],
      });
    } else if (differs(now, target) && (urlLocale(after.url) || !before || !differs(shownLocale(before), before.locale))) {
      // lang-only evidence counts only if lang was right before the switch; a static wrong lang is page-language's finding.
      add('broken-locale-route', {
        ...common, severity: 'major', confidence: urlLocale(after.url) ? 0.8 : 0.6,
        description: `Switching to ${target} landed on a page in ${now}.`, expected: `page in ${target}`, actual: `page in ${now}`,
        evidence: [{ kind: 'dom', summary: `target ${target}, landed in ${now}`, data: { before: { url: before?.url, lang: before?.lang }, after: { url: after.url, lang: after.lang } } }],
      });
    }
  }

  // locale-negotiation: a fresh context whose browser asks for requestedLocale (Accept-Language, navigator.language) opened
  // the site root and landed in a locale that is not a legitimate fallback for it.
  const shownNow = obs.requestedLocale && ctx.locales ? shownLocale(after) : null;
  const verdict = shownNow && negotiationVerdict(obs.requestedLocale!, shownNow, ctx.locales!, ctx.localeFallbacks?.[obs.requestedLocale!]);
  if (verdict) {
    const want = obs.requestedLocale!;
    add('locale-negotiation', {
      category: 'functional', severity: verdict === 'region' ? 'info' : 'major',
      confidence: verdict === 'region' ? 0.5 : urlLocale(after.url) ? 0.8 : 0.6,
      fingerprintKey: `${want}→${shownNow}`, locale: want, page: ctx.startUrl,
      description: verdict === 'region'
        ? `A browser asking for ${want} was served ${shownNow}: same language, but another configured region; needs review.`
        : `A browser asking for ${want} was served ${shownNow}, which is neither the same language and script nor a configured fallback.`,
      expected: `page in ${want} or a legitimate fallback`, actual: `page in ${shownNow}`,
      evidence: [{ kind: 'http', summary: `requested ${want}, shown ${shownNow}`,
        data: { requested: want, shown: shownNow, lang: after.lang, url: after.url, acceptLanguage: exec?.acceptLanguage ?? null } }],
    });
  }

  // untranslated-rendered-text: visible text on a target-locale state equal to the same route's text in the base locale,
  // or (ctx.resources) a base-locale resource message the target lacks (missing) or did not take (stale).
  const seen = shownLocale(after);
  const res = ctx.resources;
  // The browser's own validation messages are in the browser's language, not the app's (D9).
  const allow = new Set([...(ctx.allowlist ?? []), ...(after.validationMessages ?? [])].map(norm));
  const typedN = typed.map(norm).filter(Boolean);
  // Explicit markup, not a weak heuristic, so it may suppress (PROMPT_LOG 5): a language switcher names each language in
  // its own language (endonym), and text whose element lang names another language is declared not to be in this locale.
  // shortcut: text nested inside a switcher link (<a hreflang><span>) is not matched; record the enclosing locale link in discovery if that shows up.
  const switcher = new Set(localeLinks(after).map((l) => l.selector));
  const excluded = (selector: string, t: string, lang?: string | null) => allow.has(t) || (t.match(/\p{L}/gu)?.length ?? 0) < 2 ||
    /^\S+@\S+$|^https?:\/\//i.test(t) || OBJECT_STRING.test(t) || typedN.some((v) => t.includes(v)) || switcher.has(selector) || differs(lang ?? null, after.locale);
  if ((obs.baseline || res) && differs(after.locale, ctx.baselineLocale) && !(seen && !differs(seen, ctx.baselineLocale))) {
    const base = new Set(texts(obs.baseline).map((t) => norm(t.text)));
    const peers = (obs.peers ?? []).filter((p) => differs(p.locale, after.locale) && differs(p.locale, ctx.baselineLocale));
    const priorTexts = isSubmit(a, clicked) ? new Set(texts(before).map((t) => norm(t.text))) : undefined;
    const done = new Set<string>();
    const memo = firstSeen.get(ctx) ?? firstSeen.set(ctx, new Map()).get(ctx)!;
    for (const { selector, text, lang } of texts(after)) {
      const t = norm(text);
      if (done.has(selector) || excluded(selector, t, lang)) continue;
      const hit = base.has(t);
      const cls = res?.classify(ctx.baselineLocale, after.locale, t);
      if (!hit && cls?.classification !== 'missing' && cls?.classification !== 'stale') continue;
      done.add(selector);
      const words = t.split(' ');
      const hints = [
        words.length === 1 && 'single word',
        words.every((w) => /^\P{L}*\p{Lu}/u.test(w)) && 'every word capitalized',
        peers.length > 0 && peers.every((p) => texts(p).some((x) => norm(x.text) === t)) && 'identical in every explored locale',
      ].filter((h): h is string => !!h);
      const afterSubmit = priorTexts && !priorTexts.has(t) ? ' (appeared after the submit)' : '';
      add('untranslated-rendered-text', {
        category: 'translation', severity: hints.length ? 'info' : 'minor', confidence: hints.length ? 0.3 : 0.6,
        element: selector, fingerprintKey: `${ctx.baselineLocale}→${after.locale}`,
        // The element shows exactly the baseline string: in every target locale that is one source string left unlocalized.
        // Same baseline string at the same element of the same route (locale stripped). Selectors are often bare tags, so
        // without the route identical text on different pages would merge distinct causes; a split group is the safe side.
        groupKey: `${routeKey(pageOf(after.url, typed), after.locale)}|${selector}|${t}`,
        description: `Text "${t}"${afterSubmit} is ${hit ? `identical to the ${ctx.baselineLocale} version of this page` : `the ${ctx.baselineLocale} resource text (${cls!.classification}: ${cls!.keys.join(', ')})`}${hints.length ? `; needs human/AI review (weak hint: ${hints.join(', ')})` : ''}.`,
        expected: `text translated to ${after.locale}`, actual: `"${t}" as in ${ctx.baselineLocale}`,
        evidence: [{ kind: 'text', summary: hit ? 'same text in the base and target locale' : `${cls!.classification} translation of a base-locale resource`, data: {
          before: hit ? { locale: obs.baseline!.locale, text: t } : { locale: ctx.baselineLocale, keys: cls!.keys },
          after: { locale: after.locale, selector, text: t }, pages: [] as string[], ...(cls && { keys: cls.keys, classification: cls.classification }) } }],
      });
      // Shared chrome (header, footer) repeats on every state: one finding per (locale, selector, text) per run, keyed
      // without the page; `page` stays the first state where it was seen and evidence lists every page.
      const f = out.at(-1)!;
      f.fingerprint = fingerprint({ ...f, page: undefined, fingerprintKey: `${ctx.baselineLocale}→${after.locale}|${t}` });
      const first = memo.get(f.fingerprint) ?? memo.set(f.fingerprint, f).get(f.fingerprint)!;
      if (first !== f) out.pop();
      const pages = (first.evidence[0].data as { pages: string[] }).pages;
      if (!pages.includes(f.page!)) pages.push(f.page!);
    }
  }

  // hard-coded-candidate (opt-in): base-locale text that no resource message renders, likely hard-coded in the markup.
  // shortcut: [translate=no] is not exposed by discovery, so that exclusion is skipped; record it on TextNode if it causes noise.
  if (res && ctx.reportUnmapped && after.locale === ctx.baselineLocale) {
    const done = new Set<string>();
    for (const { selector, text, lang } of texts(after)) {
      const t = norm(text);
      if (done.has(selector) || t.split(' ').length < 2 || excluded(selector, t, lang) ||
        res.classify(ctx.baselineLocale, ctx.baselineLocale, t)?.classification !== 'hard-coded') continue;
      done.add(selector);
      add('hard-coded-candidate', {
        category: 'translation', severity: 'info', confidence: 0.3, element: selector, fingerprintKey: t,
        description: `Text "${t}" matches no ${ctx.baselineLocale} resource message; it may be hard-coded and never translated (needs review).`,
        expected: 'text rendered from a resource message', actual: `"${t}" not in any resource file`,
        evidence: [{ kind: 'text', summary: 'no resource message renders this text', data: { locale: after.locale, selector, text: t, classification: 'hard-coded' } }],
      });
    }
  }

  // locale-format: date/time/number/currency values whose intended value is known from the matching baseline state.
  if (obs.baseline && after.locale !== obs.baseline.locale)
    out.push(...observeLocaleFormats(after, obs.baseline, { application: ctx.application, baselineLocale: ctx.baselineLocale,
      fallbacks: ctx.localeFallbacks?.[after.locale], page: pageOf(after.url, typed) }));

  // Current field values, read once for lost-state and input-roundtrip.
  // The explorer's own URL/cookie switch loads a fresh document, so values vanish by design; only a reload or the app's
  // own language control (selector strategy, or a click on a locale link) can lose them by the app's fault.
  const via = a?.kind === 'reload' ? 'reload'
    : (a?.kind === 'switch-locale' || a?.kind === 'click') && exec?.localeSwitchBy === 'app-control' ? 'app-control' : undefined;
  const entered = via && exec?.ok !== false
    ? Object.entries(exec?.valuesBefore ?? {}).filter(([, v]) => v.trim() && v !== REDACTED && typed.includes(v)) : [];
  const selOf = (id: string) => elOf(id)?.selector ?? id;
  // What the browser sent = the submitted form's field values in `before`. obs.trace is the shortest path to the state,
  // so the fills that typed them may be missing; a fill that is there names the element and the variant.
  const formId = a?.kind === 'submit' ? a.formId : isSubmit(a, clicked) ? clicked?.formId : undefined;
  const fills = formId ? lastFills(obs.trace) : [];
  const sent = before?.forms.find((f) => f.id === formId)?.fields?.map((f) => f.value) ?? [];
  const submitted = [...new Set([...fills.map((f) => f.value), ...sent])].filter((v) => /[^\x00-\x7f]/.test(v) && norm(v).length >= 2)
    .map((value) => { const f = fills.find((x) => x.value === value); return { value, element: f ? selOf(f.elementId) : formId, variant: f?.variant ?? 'form-value' }; });
  const current = await readValues(page, [...new Set([...entered.map(([s]) => s), ...fills.map((f) => selOf(f.elementId))])]);

  // lost-state: values the user typed are empty after a locale switch or reload. Some apps clear on purpose → minor, ≤0.6.
  const lost = entered.filter(([s]) => current[s] === '');
  if (lost.length) {
    add('lost-state', {
      category: 'functional', severity: 'minor', confidence: 0.5, element: lost.map(([s]) => s).sort().join(', '), fingerprintKey: a!.kind,
      description: `${lost.length} entered form value(s) were cleared by ${via === 'reload' ? 'a reload' : `switching to ${target} with the app's language control`} (via ${via}).`,
      expected: 'entered values kept', actual: 'fields empty',
      evidence: lost.map(([s, v]) => ({ kind: 'dom' as const, summary: `${s}: value cleared`, data: { selector: s, before: v, after: '', via } })),
    });
  }

  // input-roundtrip: a submitted non-ASCII value is echoed back recognizably corrupted (and never intact).
  const hay = [...texts(after).map((t) => t.text), after.textSample, ...Object.values(current).filter((v): v is string => v !== null),
    ...after.forms.flatMap((f) => f.fields?.map((x) => x.value) ?? [])].map(norm);
  for (const f of submitted) {
    const v = norm(f.value);
    if (hay.some((h) => h.includes(v))) continue;
    const hit = corruptions(v).find(([, c]) => c !== v && c.length >= 4 && hay.some((h) => h.includes(c)));
    if (!hit) continue;
    add('input-roundtrip', {
      category: 'functional', severity: 'major', confidence: 0.8, element: f.element, fingerprintKey: f.variant,
      // Same corruption by the same form handler on the same (locale-free) route is one encoding bug in every locale.
      groupKey: `${routeKey(pageOf(after.url, [...typed, ...submitted.map((s) => s.value)]), after.locale)}|${formId ?? f.element}|${hit[0]}`, // typed GET values stripped
      page: pageOf(after.url, [...typed, ...submitted.map((s) => s.value)]),
      description: `The submitted ${f.variant} value came back changed: ${hit[0]}.`, expected: `"${v}" echoed unchanged`, actual: `"${hit[1]}"`,
      evidence: [{ kind: 'text', summary: `entered ${codePoints(v)}; page shows ${codePoints(hit[1])}`, data: { before: v, after: hit[1], kind: hit[0] } }],
    });
  }

  const steps = toReproduction(ctx.startUrl, ctx.contextLocale, obs.trace, [...after.elements, ...(before?.elements ?? [])]);
  for (const f of out) if (!f.reproduction.length) f.reproduction = steps;
  await attachScreenshot(page, out, ctx.artifactsDir, ctx.maskSelectors);
  return out;
}

const reverse = (s: string) => [...s].reverse().join('');

/** Recognizable corruptions of an entered value, each normalized like page text. */
function corruptions(v: string): [string, string][] {
  const bytes = Buffer.from(v, 'utf8');
  const perByte = (r: string) => [...v].map((c) => c.charCodeAt(0) < 128 ? c : r.repeat(Buffer.byteLength(c))).join('');
  return ([
    ['mojibake (UTF-8 read as Windows-1252)', new TextDecoder('windows-1252').decode(bytes)],
    ['mojibake (UTF-8 read as Latin-1)', bytes.toString('latin1')],
    ['non-ASCII characters replaced by "?"', v.replace(/[^\x00-\x7f]/gu, '?')],
    ['non-ASCII bytes replaced by "?"', perByte('?')],
    ['non-ASCII characters replaced by U+FFFD', v.replace(/[^\x00-\x7f]/gu, '�')],
    ['combining marks stripped', v.normalize('NFD').replace(/\p{M}/gu, '')],
    ['right-to-left runs reversed', v.replace(/[\p{Script=Hebrew}\p{Script=Arabic}]+/gu, reverse)],
    ['text reversed', reverse(v)],
  ] as [string, string][]).map(([k, c]) => [k, norm(c)]);
}
