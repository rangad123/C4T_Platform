// Phase 4 T19: which plural branch a page rendered for the number it shows. Visible text is matched against every branch of
// every plural message (ICU plural/selectordinal, or suffix plurals such as key_one/key_other); the number in the count slot
// is parsed in the page locale and must round-trip through Intl; Intl.PluralRules gives the branch that should have been
// used. Judged only when exactly one message matches and the shown branch is not also the expected one. Literal matching
// only (startsWith/indexOf/endsWith): no regex is built from file or page content.
import { createFinding, type Finding } from '@l10n/core';
import { TYPE, type MessageFormatElement } from '@formatjs/icu-messageformat-parser';
import { parseIcu, TOKEN_RE } from './placeholders.ts';
import { langOf, type ResourceFile } from './parse.ts';
import { normText } from './render-map.ts';

const DETECTOR = 'resources/plural-render@1';
const COUNT = 0, WILD = 1;
type Part = string | typeof COUNT | typeof WILD;
interface Branch { key: string; parts: Part[] }
interface Message { key: string; file: string; line?: number; lang: string; type: Intl.PluralRuleType; branches: Branch[]; /** i18next JSON: _zero is used for 0 in every language. */ zeroWins?: boolean }

function literalParts(text: string, count: (tok: string) => boolean, out: Part[]) {
  let at = 0;
  for (const m of text.matchAll(TOKEN_RE)) {
    out.push(text.slice(at, m.index));
    at = m.index + m[0].length;
    if (m[3]) out.push(m[0] === '%%' ? '%' : count(m[0]) ? COUNT : WILD); // tags (m[1]) render as nothing; entities (m[2]) are rare in plurals
  }
  out.push(text.slice(at));
}

/** ICU elements → parts, with `#` and the plural's own argument as the count. Undefined when a nested plural/select makes it ambiguous. */
function icuParts(els: MessageFormatElement[], arg: string): Part[] | undefined {
  const out: Part[] = [];
  for (const el of els) {
    if (el.type === TYPE.literal) literalParts(el.value, () => false, out);
    else if (el.type === TYPE.pound) out.push(COUNT);
    else if (el.type === TYPE.argument || el.type === TYPE.number) out.push(el.value === arg ? COUNT : WILD);
    else if (el.type === TYPE.tag) { const c = icuParts(el.children, arg); if (!c) return undefined; out.push(...c); }
    else if (el.type === TYPE.plural || el.type === TYPE.select) return undefined;
    else out.push(WILD); // date, time
  }
  return out;
}

/** Normalized literal segments with COUNT/WILD slots between them (adjacent slots of one kind merge). */
function tidy(parts: Part[]): Part[] {
  const out: Part[] = [];
  for (const p of parts) {
    if (typeof p === 'string') { if (typeof out.at(-1) === 'string') out[out.length - 1] += p; else out.push(p); }
    else if (out.at(-1) === WILD && p === WILD) continue;
    else out.push(p);
  }
  return out.map((p) => (typeof p === 'string' ? p.normalize('NFC').replace(/\s+/g, ' ') : p)).filter((p) => p !== '');
}

function messages(files: ResourceFile[], statics: Map<string, Set<string>>): Message[] {
  const out: Message[] = [];
  for (const f of files) {
    const lang = langOf(f.locale);
    if (!lang) continue;
    const suffix = new Map<string, Message>();
    for (const e of f.entries) {
      if (e.pluralCategory) {
        // Suffix plurals: the count is {{count}}, {count} or %d (i18next, ARB-less JSON, gettext).
        const isCount = (t: string) => /^\{\{\s*count\s*\}\}$|^\{count\}$|^%(?:1\$)?d$/.test(t);
        const m = suffix.get(e.key) ?? suffix.set(e.key, { key: e.key, file: f.path, line: e.line, lang, type: e.meta?.pluralType === 'ordinal' ? 'ordinal' : 'cardinal', branches: [], zeroWins: f.format === 'json' }).get(e.key)!;
        const parts: Part[] = [];
        literalParts(e.value, isCount, parts);
        m.branches.push({ key: e.pluralCategory, parts: tidy(parts) });
        continue;
      }
      const { ast } = parseIcu(e.value);
      // Slot-free messages (T19 composition neighbours): plain text, or ICU that is all literal.
      const plain = !e.value.includes('{') ? e.value : ast?.every((x) => x.type === TYPE.literal) ? ast.map((x) => (x as { value: string }).value).join('') : undefined;
      const t = plain !== undefined && ![...plain.matchAll(TOKEN_RE)].some((m) => m[3]) && trimPunct(normText(plain));
      if (t) (statics.get(lang) ?? statics.set(lang, new Set()).get(lang)!).add(t);
      if (!ast) continue;
      const plurals = ast.filter((x) => x.type === TYPE.plural);
      if (plurals.length !== 1 || ast.some((x) => x.type === TYPE.select)) continue;
      const p = plurals[0] as Extract<MessageFormatElement, { type: typeof TYPE.plural }>;
      const i = ast.indexOf(p);
      const before = icuParts(ast.slice(0, i), p.value), after = icuParts(ast.slice(i + 1), p.value);
      if (!before || !after) continue;
      const branches: Branch[] = [];
      for (const [key, o] of Object.entries(p.options)) {
        const body = icuParts(o.value, p.value);
        if (!body) { branches.length = 0; break; }
        branches.push({ key, parts: tidy([...before, ...body, ...after]) });
      }
      if (branches.length) out.push({ key: e.key, file: f.path, line: e.line, lang, type: p.pluralType === 'ordinal' ? 'ordinal' : 'cardinal', branches });
    }
    out.push(...[...suffix.values()].filter((m) => m.branches.length > 1));
  }
  return out;
}

/** Linear match (as render-map's matchTemplate): each slot takes ≥1 character; returns the count slot's text, '' if none, or null. */
function match(parts: Part[], text: string): string | null {
  let pos = 0, count = '', slot: Part | undefined;
  // A count slot shows a formatted number: digits and separators only, so a leading slot cannot swallow a neighbouring label.
  const take = (to: number) => { if (slot === COUNT) count = text.slice(pos, to); return slot !== COUNT || /^\p{Nd}[\p{Nd}\s.,'\u2019\u066b\u066c\u200e\u200f\u061c]*$/u.test(count); };
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (typeof p !== 'string') { slot = p; continue; }
    if (slot === undefined) { if (!text.startsWith(p)) return null; pos = p.length; continue; }
    const last = i === parts.length - 1;
    const at = last ? text.length - p.length : text.indexOf(p, pos + 1);
    if (at < pos + 1 || (last && !text.endsWith(p))) return null;
    if (!take(at)) return null;
    pos = at + p.length;
    slot = undefined;
  }
  if (slot !== undefined) { if (text.length < pos + 1 || !take(text.length)) return null; return count; }
  return pos === text.length ? count : null;
}

// \p{Cf}: bidi marks around a label or count (ar pages) are not words.
const trimPunct = (s: string) => s.replace(/^[\s\p{P}\p{S}\p{Cf}]+|[\s\p{P}\p{S}\p{Cf}]+$/gu, '');
const NUMBER_RE = /\p{Nd}+(?:[.,'\u2019 \u066b\u066c]\p{Nd}+)*/gu;

/**
 * Several messages in one text node ("Cart: 3 items", T39 "2 adults, 1 child"): a branch `pre # post` matched around a number
 * in the text, where what is left on each side is empty, or `known` messages of the locale separated by punctuation. Returns
 * the number's position and text per match.
 * shortcut: branches with one count and no other slot, neighbours without open slots ("Hi {name}" is not one); widen if real pages need it.
 */
function composed(parts: Part[], text: string, isKnown: (s: string) => boolean): { at: number; count: string }[] {
  const i = parts.indexOf(COUNT);
  if (i < 0 || parts.some((p, k) => k !== i && typeof p !== 'string')) return [];
  const pre = i > 0 ? (parts[0] as string) : '', post = i < parts.length - 1 ? (parts.at(-1) as string) : '';
  const known = (s: string) => { const t = trimPunct(s); return t === '' || isKnown(t) || t.split(/[\s\p{Cf}]*[\p{P}\p{S}]+[\s\p{Cf}]*/u).every(isKnown); };
  const out: { at: number; count: string }[] = [];
  for (const n of text.matchAll(NUMBER_RE)) {
    const start = n.index - pre.length, end = n.index + n[0].length + post.length;
    if (start < 0 || !text.startsWith(pre, start) || !text.startsWith(post, end - post.length)) continue;
    if ((start > 0 || end < text.length) && known(text.slice(0, start)) && known(text.slice(end))) out.push({ at: n.index, count: n[0] });
  }
  return out;
}

const ZEROS: [number, string][] = [[0x30, 'latn'], [0x660, 'arab'], [0x6f0, 'arabext'], [0x966, 'deva'], [0x9e6, 'beng'], [0xe50, 'thai'], [0xff10, 'fullwide']];
const zeroOf = (c: string) => { const cp = c.codePointAt(0)!; return ZEROS.find(([z]) => cp >= z && cp <= z + 9); };
const digits = (s: string) => [...s].map((c) => { const z = zeroOf(c); return z ? String(c.codePointAt(0)! - z[0]) : c; }).join('');
const spaces = (s: string) => s.replace(/[\u200e\u200f\u061c\u2066-\u2069]/g, '').replace(/\s+/g, ' ');
const GROUPINGS = ['auto', 'always', 'min2', false] as const;

/** The number a count slot shows in `locale`, only if Intl renders exactly that text for it (grouping, digits, decimals). */
export function parseCount(raw: string, locale: string): { n: number; frac: number } | null {
  const text = spaces(raw).trim();
  const shown = [...text].map(zeroOf).find(Boolean)?.[1];
  for (const numberingSystem of [undefined, 'latn', shown]) {
    let parts: Intl.NumberFormatPart[];
    try { parts = new Intl.NumberFormat(locale, { numberingSystem }).formatToParts(1234567.5); } catch { return null; }
    const group = spaces(parts.find((p) => p.type === 'group')?.value ?? ','), decimal = parts.find((p) => p.type === 'decimal')?.value ?? '.';
    const plain = digits(text.split(group).join('').replace(decimal, '.'));
    if (!/^\d{1,15}(?:\.\d{1,6})?$/.test(plain)) continue;
    const n = Number(plain), frac = plain.split('.')[1]?.length ?? 0;
    const f = (useGrouping: (typeof GROUPINGS)[number]) => spaces(new Intl.NumberFormat(locale, { numberingSystem, useGrouping, minimumFractionDigits: frac, maximumFractionDigits: frac }).format(n)).trim();
    if (GROUPINGS.some((g) => f(g) === text)) return { n, frac };
  }
  return null;
}

export interface PluralText { selector?: string; text: string }
export interface PluralIndex {
  /** Wrong plural branches among a page's texts (one finding per element and message). */
  check(input: { application: string; locale: string; page: string; texts: PluralText[] }): Finding[];
}

export function buildPluralIndex(files: ResourceFile[]): PluralIndex {
  const statics = new Map<string, Set<string>>();
  const all = messages(files, statics);
  return {
    check({ application, locale, page, texts }) {
      const lang = langOf(locale);
      const mine = all.filter((m) => m.lang === lang);
      if (!mine.length) return [];
      try { new Intl.PluralRules(locale); } catch { return []; }
      const out: Finding[] = [];
      const done = new Set<string>(); // T42: an element's direct text and its inline full text may both show one message
      const st = statics.get(lang!);
      // A neighbour in a composed node: a slot-free message, or a branch of another plural message with no open slot.
      const knownBesides = (key: string) => (s: string) => !!st?.has(s) || mine.some((m) => m.key !== key && m.branches.some((b) => !b.parts.includes(WILD) && match(b.parts, s) !== null));
      type Hit = { m: Message; b: { b: Branch; count: string | null }[] };
      for (const t of texts) {
        const text = normText(t.text);
        const here: string[] = [];
        const hits: Hit[] = mine.map((m) => ({ m, b: m.branches.map((b) => ({ b, count: match(b.parts, text) })).filter((x) => x.count !== null) })).filter((x) => x.b.length);
        let groups = [hits];
        if (!hits.length) {
          // Composed: each number position is judged on its own, so two plural messages in one node are two verdicts.
          const at = new Map<number, Hit[]>();
          for (const m of mine) for (const b of m.branches) for (const c of composed(b.parts, text, knownBesides(m.key))) {
            const g = at.get(c.at) ?? at.set(c.at, []).get(c.at)!;
            const h = g.find((x) => x.m === m) ?? (g.push({ m, b: [] }), g.at(-1)!);
            h.b.push({ b, count: c.count });
          }
          groups = [...at.values()];
        }
        for (const hits of groups) {
          if (new Set(hits.map((h) => h.m.key)).size !== 1) continue; // no message, or ambiguous between messages
          const verdicts = hits.map(({ m, b }) => {
            const counts = [...new Set(b.map((x) => x.count).filter((c): c is string => !!c))];
            if (counts.length !== 1) return undefined; // count not shown, or two readings
            const v = parseCount(counts[0], locale);
            if (!v) return undefined;
            const exact = m.branches.find((x) => x.key === `=${v.n}`);
            const category = new Intl.PluralRules(locale, { type: m.type, minimumFractionDigits: v.frac }).select(v.n);
            const zero = v.n === 0 && m.zeroWins ? m.branches.find((x) => x.key === 'zero') : undefined;
            const expected = exact ?? zero ?? m.branches.find((x) => x.key === category);
            if (b.some((x) => x.b === expected)) return null; // correct
            // No branch for the category the locale needs: ICU falls back to "other". Often wrong grammar ("1 Bewertungen"), but
            // the forms may coincide (de "1 Artikel"), so that case is a review candidate.
            if (!expected) return category === 'other' || !b.some((x) => x.b.key === 'other') ? null : { m, v, category, expected: category, shown: ['other'], missing: true };
            return { m, v, category, expected: expected.key, shown: b.map((x) => x.b.key), missing: false };
          });
          if (verdicts.some((v) => v === null) || verdicts.some((v) => v === undefined)) continue;
          const vs = verdicts as NonNullable<(typeof verdicts)[number]>[];
          const v = vs.find((x) => !x.missing) ?? vs[0];
          // One resource with the expected form shows the forms differ, so the fallback is not a coincidence.
          const sure = vs.some((x) => !x.missing);
          if (done.has(`${t.selector}\0${v.m.key}`)) continue; // already judged on an earlier text of this element
          here.push(`${t.selector}\0${v.m.key}`);
          out.push(createFinding({
            application, category: 'linguistic', subcategory: 'wrong-plural-form', method: 'deterministic', detector: DETECTOR, locale, page,
            ...(t.selector && !/^[a-z][a-z0-9-]*$/i.test(t.selector) && { element: t.selector }), fingerprintKey: v.m.key,
            severity: 'minor', confidence: sure ? 0.8 : 0.4,
            description: v.missing
              ? `"${text}" shows the "other" form of "${v.m.key}" for ${v.v.n}: ${locale} uses "${v.category}" there, and the message has no "${v.category}" form (needs review: the forms may coincide).`
              : `"${text}" uses the "${v.shown.join('/')}" form of "${v.m.key}" for ${v.v.n}, but ${locale} uses "${v.expected}" (${v.m.type} category "${v.category}").`,
            expected: `the "${v.expected}" form`, actual: `the "${v.shown.join('/')}" form`,
            evidence: [{ kind: 'text', summary: `${t.selector ?? '(page)'}: "${text}" → ${v.m.key} [${v.shown.join('/')}], number ${v.v.n}, expected [${v.expected}]${v.missing ? ' (not in the message)' : ''}`,
              data: { selector: t.selector, text, key: v.m.key, resources: vs.map((x) => x.m.file), number: v.v.n, pluralType: v.m.type, category: v.category, expected: v.expected, shown: v.shown, branchMissing: v.missing } }],
            sourceRefs: vs.map((x) => `${x.m.file}:${x.m.line ?? 1}`),
          }));
        }
        if (t.selector !== undefined) for (const k of here) done.add(k);
      }
      return out;
    },
  };
}
