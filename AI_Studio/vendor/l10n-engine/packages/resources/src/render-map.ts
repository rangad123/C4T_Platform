// Rendered page text → message keys. Messages compile to literal segments with ≥1-char wildcards between them;
// matching is startsWith / indexOf / endsWith only: no regex is ever built from file or page content (no ReDoS).
import { TYPE, type MessageFormatElement } from '@formatjs/icu-messageformat-parser';
import { parseIcu, TOKEN_RE } from './placeholders.ts';
import { langOf, type ResourceFile } from './parse.ts';

const WILD = 0, OPEN = 1, CLOSE = 2;
type Tok = string | typeof WILD | typeof OPEN | typeof CLOSE;
/** One template = literal segments; a wildcard (≥1 char) sits between each two. Length 1 = exact text. */
export type Template = string[];

const MAX_TEMPLATES = 64;
const ENTITIES = new Map([['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"], ['nbsp', ' ']]);
const VOID_TAG = /^<(?:br|hr|img|input|wbr)\b/i;
const PLACEHOLDER_TAG = /^<(?:x|ph)\b/i; // XLIFF inline placeholders

function entity(s: string): Tok {
  const m = /^&#(x?)([0-9a-f]+);$/i.exec(s);
  if (!m) return ENTITIES.get(s.slice(1, -1)) ?? WILD;
  try { return String.fromCodePoint(parseInt(m[2], m[1] ? 16 : 10)); } catch { return WILD; }
}

function scanLiteral(text: string, out: Tok[]) {
  let at = 0;
  for (const m of text.matchAll(TOKEN_RE)) {
    out.push(text.slice(at, m.index));
    at = m.index + m[0].length;
    const tok = m[0];
    if (m[1]) {
      if (tok.startsWith('<!--')) continue;
      if (tok.startsWith('</')) out.push(CLOSE);
      else if (tok.endsWith('/>') || VOID_TAG.test(tok)) out.push(PLACEHOLDER_TAG.test(tok) ? WILD : ' ');
      else out.push(OPEN);
    } else if (m[2]) out.push(entity(tok));
    else out.push(tok === '%%' ? '%' : WILD);
  }
  out.push(text.slice(at));
}

/** Every branch combination of an ICU element list (capped at MAX_TEMPLATES). */
function sequences(els: MessageFormatElement[]): Tok[][] {
  let acc: Tok[][] = [[]];
  const append = (parts: Tok[][]) => { acc = acc.flatMap((a) => parts.map((p) => [...a, ...p])).slice(0, MAX_TEMPLATES); };
  for (const el of els) {
    switch (el.type) {
      case TYPE.literal: { const t: Tok[] = []; scanLiteral(el.value, t); append([t]); break; }
      case TYPE.plural: case TYPE.select: append(Object.values(el.options).flatMap((o) => sequences(o.value))); break;
      case TYPE.tag: append(sequences(el.children).map((c) => [OPEN, ...c, CLOSE])); break;
      default: append([[WILD]]); // argument, number, date, time, # (pound)
    }
  }
  return acc;
}

function toTemplate(toks: Tok[]): Template {
  const segs = [''];
  for (const t of toks) {
    if (t === OPEN || t === CLOSE) continue;
    if (t !== WILD) segs[segs.length - 1] += t;
    else if (segs.length === 1 || segs.at(-1) !== '') segs.push(''); // adjacent wildcards merge
  }
  const n = segs.map((s) => s.normalize('NFC').replace(/\s+/g, ' '));
  n[0] = n[0].trimStart();
  n[n.length - 1] = n.at(-1)!.trimEnd();
  return n;
}

/** Tags transparent, plus the split-text view: the outer text with each tag replaced by a space, and each tag's own text. */
function variants(seq: Tok[]): Tok[][] {
  if (!seq.includes(OPEN)) return [seq];
  const outer: Tok[] = [], inner: Tok[][] = [];
  let depth = 0;
  for (const t of seq) {
    if (t === OPEN && depth++ === 0) { outer.push(' '); inner.push([]); continue; }
    if (t === CLOSE && depth > 0) { if (--depth === 0) continue; }
    if (depth > 0) inner.at(-1)!.push(t); else outer.push(t);
  }
  return [seq, outer, ...inner];
}

export const normText = (s: string) => s.normalize('NFC').replace(/\s+/g, ' ').trim(); // \s covers NBSP and NNBSP

/**
 * Templates a message can render as. ICU arguments, number/date/time, `#`, `%s`, `%1$s`, `{{x}}`, `<x/>`/`<ph/>`
 * become wildcards; plural/select give one template per branch (≤64); entities are decoded. `split` adds the split-text views.
 */
export function compileMessage(value: string, split = true): Template[] {
  const { ast } = parseIcu(value);
  let seqs: Tok[][];
  if (ast) seqs = sequences(ast);
  else { const t: Tok[] = []; scanLiteral(value, t); seqs = [t]; }
  const seen = new Map<string, Template>();
  for (const s of seqs) for (const v of split ? variants(s) : [s]) {
    const tpl = toTemplate(v);
    seen.set(tpl.join('\u0000'), tpl);
  }
  return [...seen.values()].slice(0, MAX_TEMPLATES);
}

/** Linear segment match: prefix, each middle segment at its earliest position after a ≥1-char gap, suffix. */
export function matchTemplate(tpl: Template, text: string): boolean {
  if (tpl.length === 1) return text === tpl[0];
  if (!text.startsWith(tpl[0])) return false;
  let pos = tpl[0].length;
  for (let i = 1; i < tpl.length - 1; i++) {
    const at = text.indexOf(tpl[i], pos + 1);
    if (at < 0) return false;
    pos = at + tpl[i].length;
  }
  const last = tpl.at(-1)!;
  return text.length - last.length >= pos + 1 && text.endsWith(last);
}

export type RenderClass = 'missing' | 'stale' | 'hard-coded';
export interface RenderIndex {
  /** Keys whose message (in `locale`'s language) renders exactly as `text`. Several keys = ambiguous. */
  matchText(locale: string, text: string): string[];
  /**
   * Text on a `locale` page: undefined when a `locale` message renders it (or either language has no catalogue);
   * otherwise missing (baseline message, key absent from the target), stale (target has the key but the page shows
   * the baseline text) or hard-coded (no message in either language).
   */
  classify(baselineLocale: string, locale: string, text: string): { keys: string[]; classification: RenderClass } | undefined;
  /** True when a `locale` message without any placeholder renders exactly as `text`: its braces, % or tags are literal (T12). */
  literal(locale: string, text: string): boolean;
}

interface LangIndex { exact: Map<string, Set<string>>; templates: { tpl: Template; key: string }[]; keys: Set<string> }

/** Per-language index of every message. Files without a locale (the PO source side) are skipped. */
export function buildRenderIndex(files: ResourceFile[]): RenderIndex {
  const langs = new Map<string, LangIndex>();
  for (const f of files) {
    const lang = langOf(f.locale);
    if (!lang) continue;
    const li = langs.get(lang) ?? langs.set(lang, { exact: new Map(), templates: [], keys: new Set() }).get(lang)!;
    for (const e of f.entries) {
      li.keys.add(e.key);
      for (const tpl of compileMessage(e.value)) {
        if ((tpl.join('').match(/\p{L}/gu)?.length ?? 0) < 2) continue; // too generic to name a key
        if (tpl.length === 1) (li.exact.get(tpl[0]) ?? li.exact.set(tpl[0], new Set()).get(tpl[0])!).add(e.key);
        else li.templates.push({ tpl, key: e.key });
      }
    }
  }
  // ICU messages that are pure text after unquoting ('{' … '}'): their braces are meant to be shown.
  const literals = new Map<string, Set<string>>();
  for (const f of files) {
    const lang = langOf(f.locale);
    if (lang) for (const e of f.entries) {
      if (!e.value.includes("'{")) continue;
      const { ast } = parseIcu(e.value);
      if (ast?.every((x) => x.type === TYPE.literal)) (literals.get(lang) ?? literals.set(lang, new Set()).get(lang)!).add(normText(ast.map((x) => (x as { value: string }).value).join('')));
    }
  }
  const matchText = (locale: string, text: string): string[] => {
    const li = langs.get(langOf(locale) ?? '');
    if (!li) return [];
    const t = normText(text);
    const exact = li.exact.get(t);
    if (exact) return [...exact];
    return [...new Set(li.templates.filter((x) => matchTemplate(x.tpl, t)).map((x) => x.key))];
  };
  return {
    matchText,
    literal: (locale, text) => !!literals.get(langOf(locale) ?? '')?.has(normText(text)),
    classify(baselineLocale, locale, text) {
      const target = langs.get(langOf(locale) ?? '');
      if (!target || !langs.has(langOf(baselineLocale) ?? '') || matchText(locale, text).length) return undefined;
      const keys = matchText(baselineLocale, text);
      if (!keys.length) return { keys, classification: 'hard-coded' };
      const present = keys.filter((k) => target.keys.has(k));
      return present.length ? { keys: present, classification: 'stale' } : { keys, classification: 'missing' };
    },
  };
}
