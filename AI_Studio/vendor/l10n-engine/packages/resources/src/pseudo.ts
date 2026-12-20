import { globSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { parse as parseJsonAst, type AnyNode } from '@humanwhocodes/momoa';
import YAML, { isMap, isScalar } from 'yaml';
import { po as gettextPo } from 'gettext-parser';
import { TYPE, type MessageFormatElement } from '@formatjs/icu-messageformat-parser';
import { parseIcu, TOKEN_RE } from './placeholders.ts';
import { formatFromPath, parseResource, railsRootLocale, YAML_OPTIONS, type ParseProblem, type ResourceFormat } from './parse.ts';

export interface PseudoOptions {
  /** Replace ASCII letters with accented look-alikes (default true). */
  accents?: boolean;
  /** Padding appended, as % of the source's literal text length (default 35). */
  expansion?: number;
  /** Wrap in [ ] so truncation is visible (default true). */
  brackets?: boolean;
  /** Inject CJK ideographs/kana/hangul after each word (font fallback, line breaking). */
  cjk?: boolean;
  /** Replace letters with Hebrew (strong RTL) letters; the pseudo locale becomes ar-XB, dir=rtl. */
  rtl?: boolean;
  /** Combining marks, an astral-plane ideograph and a ZWJ emoji sequence. */
  unicodeStress?: boolean;
}

// Our own maps (not derived from formatjs/tryggvigy/Mozilla). Every value is one UTF-16 unit,
// and none is an ICU/HTML syntax character, so ICU quoting and offsets stay intact.
const ACCENT_FROM = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
const ACCENT_TO = 'äƀçďëƒĝĥïĵķľɱñöþʠřšťüṽŵẋÿžÄƁÇĎËƑĜĤÏĴĶĽṀÑÖƤǪŘŠŤÜṼŴẊŸŽ';
const RTL_TO = 'אבגדהוזחטיכלמנסעפצקרשתךםןף';
const CJK = ['字', '語', '漢', 'テ', 'ス', 'ト', '한', '국'];
const COMBINING = ['́', '̈', '̣', '̰'];
const STRESS_TAIL = ' \u{2070E}\u{1F469}‍\u{1F4BB}'; // 𠜎 (CJK Ext-B, astral) + 👩‍💻 (ZWJ sequence)
const PAD_WORDS = 'one two three four five six seven eight nine ten ';

const accentMap = new Map([...ACCENT_FROM].map((c, i) => [c, [...ACCENT_TO][i]]));
const rtlMap = new Map([...ACCENT_FROM].map((c, i) => [c, RTL_TO[i % 26]]));

export function pseudoLocale(opts: PseudoOptions = {}): { locale: string; dir: 'ltr' | 'rtl' } {
  return opts.rtl ? { locale: 'ar-XB', dir: 'rtl' } : { locale: 'en-XA', dir: 'ltr' };
}

/** Transforms plain text only; tags, entities and every placeholder syntax pass through byte-identical. */
function transformText(text: string, o: Required<PseudoOptions>, counter: { letters: number; text: number }): string {
  let out = '';
  let last = 0;
  const plain = (s: string) => {
    counter.text += s.length;
    let r = '';
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      const isLetter = /[A-Za-z]/.test(c);
      r += isLetter ? (o.rtl ? rtlMap.get(c)! : o.accents ? accentMap.get(c)! : c) : c;
      if (!isLetter) continue;
      counter.letters++;
      if (o.unicodeStress && counter.letters % 3 === 0) r += COMBINING[counter.letters % COMBINING.length];
      if (o.cjk && !/[A-Za-z]/.test(s[i + 1] ?? '')) r += CJK[counter.letters % CJK.length];
    }
    return r;
  };
  for (const m of text.matchAll(TOKEN_RE)) {
    out += plain(text.slice(last, m.index)) + m[0];
    last = m.index + m[0].length;
  }
  return out + plain(text.slice(last));
}

function literalSpans(els: MessageFormatElement[], acc: [number, number][]) {
  for (const el of els) {
    if (el.type === TYPE.literal && el.location) acc.push([el.location.start.offset, el.location.end.offset]);
    else if (el.type === TYPE.tag) literalSpans(el.children, acc);
    else if (el.type === TYPE.plural || el.type === TYPE.select) for (const opt of Object.values(el.options)) literalSpans(opt.value, acc);
  }
  return acc;
}

/**
 * Pseudo-localizes one message. ICU messages: only literal text spans of the ICU AST change, so
 * arguments, plural/select selectors, `#`, tags and quoting stay byte-identical. Non-ICU strings
 * (i18next `{{x}}`, printf, HTML with attributes): tokenized, only plain text changes.
 */
export function pseudoLocalize(message: string, opts: PseudoOptions = {}): string {
  const o: Required<PseudoOptions> = { accents: true, expansion: 35, brackets: true, cjk: false, rtl: false, unicodeStress: false, ...opts };
  const counter = { letters: 0, text: 0 };
  const { ast } = parseIcu(message);
  let out: string;
  if (ast) {
    out = '';
    let last = 0;
    for (const [s, e] of literalSpans(ast, []).sort((a, b) => a[0] - b[0])) {
      out += message.slice(last, s) + transformText(message.slice(s, e), o, counter);
      last = e;
    }
    out += message.slice(last);
  } else out = transformText(message, o, counter);
  if (o.unicodeStress && counter.letters) out += STRESS_TAIL;
  const pad = Math.round((counter.text * o.expansion) / 100);
  if (pad > 0) {
    let p = '';
    while (p.length < pad) p += PAD_WORDS;
    out += transformText(` ${p}`.slice(0, pad), { ...o, cjk: false, unicodeStress: false }, { letters: 0, text: 0 });
  }
  return o.brackets ? `[${out}]` : out;
}

export interface PseudoFileResult {
  format: ResourceFormat;
  locale: string;
  dir: 'ltr' | 'rtl';
  /** Undefined when the input has syntax/unsafe problems. */
  content?: string;
  problems: ParseProblem[];
}

/**
 * Writes a pseudo-localized copy of a JSON, ARB, YAML or PO resource in the same format,
 * editing the original text in place where possible so structure, order and comments survive.
 */
export function pseudoLocalizeFile(path: string, text: string, opts: PseudoOptions = {}): PseudoFileResult {
  const { locale, dir } = pseudoLocale(opts);
  const format = formatFromPath(path);
  const base = { format: format ?? 'json', locale, dir } as const;
  if (format !== 'json' && format !== 'arb' && format !== 'yaml' && format !== 'po') {
    return { ...base, problems: [{ kind: 'syntax', message: `Pseudo-localized write-back is not supported for ${format ?? 'this'} format` }] };
  }
  const problems = parseResource(path, text)[0].problems;
  if (problems.some((p) => p.kind !== 'duplicate-key')) return { ...base, problems };
  text = text.replace(/^\uFEFF/, '');
  const pl = (s: string) => pseudoLocalize(s, opts);

  if (format === 'json' || format === 'arb') {
    const edits: [number, number, string][] = [];
    const walk = (node: AnyNode, top: boolean) => {
      if (node.type === 'Object') for (const m of node.members) {
        const name = (m.name as { value: string }).value;
        if (format === 'arb' && top && name.startsWith('@')) {
          if (name === '@@locale' && m.value.type === 'String') edits.push([m.value.loc.start.offset, m.value.loc.end.offset, JSON.stringify(locale)]);
          continue;
        }
        walk(m.value, false);
      }
      else if (node.type === 'Array') for (const el of node.elements) walk(el.value, false);
      else if (node.type === 'String') edits.push([node.loc.start.offset, node.loc.end.offset, JSON.stringify(pl(node.value))]);
    };
    walk(parseJsonAst(text, { mode: 'json' }).body, true);
    let out = text;
    for (const [s, e, r] of edits.sort((a, b) => b[0] - a[0])) out = out.slice(0, s) + r + out.slice(e);
    return { ...base, content: out, problems };
  }

  if (format === 'yaml') {
    const doc = YAML.parseDocument(text, YAML_OPTIONS);
    const rails = railsRootLocale(doc);
    YAML.visit(doc, { Scalar(key, node) { if (key !== 'key' && typeof node.value === 'string') node.value = pl(node.value); } });
    if (rails && isMap(doc.contents)) { const k = doc.contents.items[0].key; if (isScalar(k)) k.value = locale; }
    return { ...base, content: doc.toString({ lineWidth: 0 }), problems };
  }

  const po = gettextPo.parse(text, { validation: false });
  const nplurals = Number(/nplurals\s*=\s*(\d+)/.exec(po.headers['Plural-Forms'] ?? '')?.[1] ?? 2);
  for (const ctx of Object.keys(po.translations)) for (const id of Object.keys(po.translations[ctx])) {
    const t = po.translations[ctx][id];
    if (!ctx && !id) continue;
    t.msgstr = t.msgid_plural !== undefined ? Array.from({ length: nplurals }, (_, i) => pl(i === 0 ? t.msgid : t.msgid_plural!)) : [pl(t.msgid)];
    if (t.comments?.flag) t.comments.flag = t.comments.flag.replace(/,?\s*fuzzy/, '').replace(/^,\s*/, '');
  }
  po.headers.Language = locale;
  if (!po.headers['Plural-Forms']) po.headers['Plural-Forms'] = 'nplurals=2; plural=(n != 1);';
  return { ...base, content: gettextPo.compile(po).toString('utf8'), problems };
}

/**
 * T25: pseudo-localizes every file the globs match (relative to `dir`) and writes it to `out` ({locale} = the pseudo locale,
 * {name} = the source file name), for an app that loads that locale. Writes nothing when any file fails or would be
 * overwritten by another output or would overwrite a source file.
 */
export function writePseudoResources(dir: string, globs: string[], out: string, opts: PseudoOptions = {}): { locale: string; written: string[]; problems: string[] } {
  const { locale } = pseudoLocale(opts);
  const problems: string[] = [];
  const sources = new Set<string>();
  for (const g of globs) {
    const hits = globSync(g, { cwd: dir }).map((p) => resolve(dir, p));
    if (!hits.length) problems.push(`pseudo.files: ${JSON.stringify(g)} matches no file`);
    hits.sort().forEach((p) => sources.add(p));
  }
  const results = new Map<string, string>();
  for (const src of sources) {
    const dest = resolve(dir, out.replaceAll('{locale}', locale).replaceAll('{name}', basename(src)));
    if (sources.has(dest)) { problems.push(`pseudo.out: ${dest} would overwrite a source file`); continue; }
    if (results.has(dest)) { problems.push(`pseudo.out: several files map to ${dest}; put {name} in the path`); continue; }
    const r = pseudoLocalizeFile(src, readFileSync(src, 'utf8'), opts);
    if (r.content === undefined) problems.push(...r.problems.map((p) => `pseudo.files: ${src}: ${p.message}`));
    else results.set(dest, r.content);
  }
  if (problems.length) return { locale, written: [], problems };
  for (const [dest, content] of results) { mkdirSync(dirname(dest), { recursive: true }); writeFileSync(dest, content); }
  return { locale, written: [...results.keys()], problems };
}
