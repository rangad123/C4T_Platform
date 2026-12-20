// What the agent has seen. Pure: no browser imports.
import { createHash } from 'node:crypto';

export interface UiElement {
  id: string; role: string; tag: string; name: string; selector: string; href?: string;
  /** `type` attribute of <input> AND <button> (e.g. "submit", "button", "password", "file"). */
  inputType?: string;
  formId?: string; inNav: boolean; visible: boolean; enabled: boolean;
  /** maxlength attribute when present. */
  maxLength?: number;
  /** <a download> */
  download?: boolean;
  /** autocomplete attribute of inputs (lowercased), e.g. "cc-number", "current-password": evidence redaction keys on it. */
  autocomplete?: string;
}

export interface FormInfo {
  id: string;
  /** Lowercased form method; null when unknown (e.g. JS-only form). */
  method: string | null;
  /** Resolved action URL; null when unknown. */
  action: string | null;
  /** Name/current value of each field a submit would send (hidden included); password, file and cc-/one-time-code values are ''. */
  fields?: { name: string; value: string }[];
}

export interface PageSnapshot {
  url: string; locale: string; title: string; lang: string | null; dir: string;
  elements: UiElement[]; forms: FormInfo[]; textSample: string;
  /** Visible leaf text blocks (bounded) for cross-locale comparison. Not part of stateKey. `lang`: canonical tag of the nearest element-level lang attribute. */
  texts?: { selector: string; text: string; lang?: string }[];
  /** T42: full text (child elements included) of a text element whose children are few, inline and non-interactive, ≤ 100 chars.
   *  Read only by the plural check; not part of stateKey. */
  inlineTexts?: { selector: string; text: string }[];
  /** Language-selector candidates: hreflang, a[lang], <select> options; `locale` is a canonical BCP-47 tag. */
  localeLinks?: { selector: string; locale: string; href?: string }[];
  /** The browser's own constraint-validation messages (controls' validationMessage): in the browser's language, not the app's. */
  validationMessages?: string[];
  /** T113: discovery passes ('elements', 'texts') that the pathological-page time cap cut short; absent when none was. */
  timeCut?: string[];
  /** T128: discovery passes that the work count cut short (a page too large to read whole); absent when none was. */
  workCut?: string[];
}

/** All digits, a UUID, or a token of 8+ chars with 3+ digits (session/record ids). */
const isVolatile = (seg: string) => /^\d+$/.test(seg) || /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(seg) ||
  (seg.length >= 8 && (seg.match(/\d/g)?.length ?? 0) >= 3);

function isLocaleSegment(seg: string, locale: string): boolean {
  const s = seg.toLowerCase().replace('_', '-');
  const l = locale.toLowerCase().replace('_', '-');
  return s === l || s === l.split('-')[0];
}

/** Drops the fragment and sorts the query (same page regardless of param order). Unparseable input is returned as is. */
export function normalizeUrl(url: string): string {
  try {
    const u = new URL(url);
    u.hash = '';
    u.searchParams.sort();
    return u.toString();
  } catch {
    return url;
  }
}

/**
 * Locale-independent route: origin + path with the locale segment replaced by "{locale}" and numeric/id-like
 * segments by "{id}", plus sorted query keys (values that equal the locale also become "{locale}").
 * /de/products and /fr/products give the same route.
 */
export function routeKey(url: string, locale: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  const path = u.pathname.split('/').map((seg) =>
    !seg ? seg : isLocaleSegment(seg, locale) ? '{locale}' : isVolatile(seg) ? '{id}' : seg).join('/');
  const query = [...u.searchParams].map(([k, v]) => `${k}=${isLocaleSegment(v, locale) ? '{locale}' : isVolatile(v) ? '{id}' : v}`).sort();
  return `${u.origin}${path}${query.length ? '?' + query.join('&') : ''}`;
}

/**
 * Stable state id: route + locale + structural signature of the visible elements.
 * Ignores text, element ids, selectors and hrefs (volatile ids, React/Vue generated attrs, translated labels).
 * The signature is a deduplicated set of element shapes and form shapes, so a list growing by one item does not
 * create a new state, but a new kind of control or a new form shape does.
 */
const keys = new WeakMap<PageSnapshot, string>();
/** T111: computed once per snapshot object (20-80 ms at 20,000 elements); a snapshot must not be mutated after it is keyed. */
export function stateKey(s: PageSnapshot): string {
  let k = keys.get(s);
  if (k === undefined) keys.set(s, k = computeKey(s));
  return k;
}
function computeKey(s: PageSnapshot): string {
  const visible = s.elements.filter((e) => e.visible);
  const shape = (e: UiElement) => `${e.role}|${e.tag.toLowerCase()}|${e.inputType ?? ''}|${e.inNav ? 'nav' : ''}`;
  const elements = [...new Set(visible.map(shape))].sort();
  const byForm = new Map<string, string[]>();
  for (const e of visible) if (e.formId) byForm.set(e.formId, byForm.get(e.formId) ?? []).get(e.formId)!.push(shape(e)); // T100: not a copy per field
  const methods = new Map(s.forms.map((f) => [f.id, f.method ?? '?']));
  const forms = [...new Set([...byForm].map(([id, shapes]) => `${methods.get(id) ?? '?'}:${[...new Set(shapes)].sort().join(',')}`))].sort();
  const parts = [routeKey(s.url, s.locale), s.locale, s.dir, elements, forms];
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
}
