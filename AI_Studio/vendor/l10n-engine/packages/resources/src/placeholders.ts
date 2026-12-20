// Adapted from Shipi18n/shipi18n@23a94eca58f072b44b1f46528e0eed21eafe4cf6:packages/core/src/placeholders.js (Apache-2.0). Modified: ported only the non-ICU `PAT` regex set and the printf-slot / `{{ }}` identity normalization to TypeScript; merged the patterns into one ordered alternation; added `%%`, `%i/%u/%c`, HTML tag and entity tokens; counts placeholders as MULTISETS (upstream compares sets) with max-over-branches for ICU plural/select; ICU arguments come from the formatjs AST.
import { parse, TYPE, type MessageFormatElement } from '@formatjs/icu-messageformat-parser';

/** Non-ICU placeholder grammars, in priority order (earlier alternatives win at the same offset). */
const PAT = {
  PERCENT: String.raw`%%`, // escaped percent: never a placeholder
  DOUBLE: String.raw`\{\{\s*[^{}]+?\s*\}\}`, // {{name}} {{ name }} {{count, number}}
  TFUNC: String.raw`\$t\([^)]*\)`, // $t(key)
  RUBY: String.raw`%\{[^}]+\}`, // %{name}
  RUBY_FMT: String.raw`%<[^>]+>[sdfi]`, // %<name>s
  PY_NAMED: String.raw`%\([^)]+\)[sdifr]`, // %(name)s
  POSITIONAL: String.raw`%\d+\$(?:@|l{1,2}[du]|[sdfxiuc])`, // %1$s %1$@ %2$lld
  APPLE_LONG: String.raw`%l{1,2}[du]`, // %lld %ld
  APPLE_OBJ: String.raw`%@`, // %@
  PRINTF_PREC: String.raw`%\.\d+f`, // %.2f
  PRINTF: String.raw`%[sdfxiuc]`, // %s %d
  BRACE: String.raw`\{[a-zA-Z0-9_.]+\}`, // {name} {0}
};
const TAG = String.raw`<!--[\s\S]*?-->|</?[A-Za-z][\w:.-]*(?:\s+[^<>]*?)?\s*/?>`; // <b> </b> <br/> <br /> <a href="x">
const ENTITY = String.raw`&(?:#\d+|#x[0-9a-fA-F]+|[A-Za-z][A-Za-z0-9]*);`;

/** Group 1 = tag/comment, group 2 = entity, group 3 = placeholder. Always reset lastIndex or use matchAll. */
export const TOKEN_RE = new RegExp(`(${TAG})|(${ENTITY})|(${Object.values(PAT).join('|')})`, 'g');

export type Counts = Map<string, number>;
export interface PluralUse { name: string; type: 'cardinal' | 'ordinal'; keys: string[]; /** Keys whose branch never shows the number. */ countless: string[] }
export interface MessageShape {
  placeholders: Counts;
  tags: Counts;
  /** Parsed as ICU and has at least one ICU argument/plural/select/tag. */
  icu: boolean;
  icuError?: string;
  plurals: PluralUse[];
}

const add = (m: Counts, k: string, n = 1) => m.set(k, (m.get(k) ?? 0) + n);
const maxMerge = (into: Counts, from: Counts) => { for (const [k, v] of from) if (v > (into.get(k) ?? 0)) into.set(k, v); };

/** Identity of one placeholder token, so `%@ %@` ≡ `%1$@ %2$@` and `{{ x }}` ≡ `{{x}}`. */
function identity(tok: string, state: { slot: number }): string | undefined {
  if (tok === '%%') return undefined;
  let m: RegExpExecArray | null;
  if ((m = /^%(\d+)\$(.+)$/.exec(tok))) return `%${m[1]}$${m[2]}`;
  if ((m = /^%(?![{<(])(.+)$/.exec(tok))) return `%${++state.slot}$${m[1]}`;
  if ((m = /^\{\{\s*([^{},]+?)\s*(?:,.*)?\}\}$/.exec(tok))) return `{{${m[1]}}}`;
  return tok;
}

function tagIdentity(tok: string): string | undefined {
  if (tok.startsWith('<!--')) return undefined;
  const m = /^<(\/?)([A-Za-z][\w:.-]*)[\s\S]*?(\/?)>$/.exec(tok)!;
  return m[1] ? `</${m[2]}>` : m[3] ? `<${m[2]}/>` : `<${m[2]}>`;
}

function scanText(text: string, out: { placeholders: Counts; tags: Counts }, state: { slot: number }) {
  for (const m of text.matchAll(TOKEN_RE)) {
    if (m[1]) { const t = tagIdentity(m[1]); if (t) add(out.tags, t); }
    else if (m[3]) { const id = identity(m[3], state); if (id) add(out.placeholders, id); }
  }
}

function walk(els: MessageFormatElement[], state: { slot: number }, plurals: PluralUse[]) {
  const out = { placeholders: new Map() as Counts, tags: new Map() as Counts };
  for (const el of els) {
    switch (el.type) {
      case TYPE.literal: scanText(el.value, out, state); break;
      case TYPE.argument: add(out.placeholders, `{${el.value}}`); break;
      case TYPE.number: add(out.placeholders, `{${el.value}, number}`); break;
      case TYPE.date: add(out.placeholders, `{${el.value}, date}`); break;
      case TYPE.time: add(out.placeholders, `{${el.value}, time}`); break;
      case TYPE.plural:
      case TYPE.select: {
        const kind = el.type === TYPE.select ? 'select' : el.pluralType === 'ordinal' ? 'selectordinal' : 'plural';
        add(out.placeholders, `{${el.value}, ${kind}}`);
        if (el.type === TYPE.plural) plurals.push({ name: el.value, type: el.pluralType === 'ordinal' ? 'ordinal' : 'cardinal', keys: Object.keys(el.options), countless: Object.keys(el.options).filter((k) => !showsCount(el.options[k].value, el.value)) });
        // A branch is chosen at runtime, so a placeholder repeated across branches counts once (max, not sum).
        const branch = { placeholders: new Map() as Counts, tags: new Map() as Counts };
        for (const opt of Object.values(el.options)) {
          const b = walk(opt.value, state, plurals);
          maxMerge(branch.placeholders, b.placeholders);
          maxMerge(branch.tags, b.tags);
        }
        for (const [k, v] of branch.placeholders) add(out.placeholders, k, v);
        for (const [k, v] of branch.tags) add(out.tags, k, v);
        break;
      }
      case TYPE.tag: {
        add(out.tags, `<${el.value}>`);
        add(out.tags, `</${el.value}>`);
        const c = walk(el.children, state, plurals);
        for (const [k, v] of c.placeholders) add(out.placeholders, k, v);
        for (const [k, v] of c.tags) add(out.tags, k, v);
        break;
      }
    }
  }
  return out;
}

/** A plural branch shows its number via `#` (not one belonging to a nested plural) or the argument itself. */
function showsCount(els: MessageFormatElement[], name: string, pound = true): boolean {
  return els.some((el) => (pound && el.type === TYPE.pound)
    || ((el.type === TYPE.argument || el.type === TYPE.number) && el.value === name)
    || (el.type === TYPE.tag && showsCount(el.children, name, pound))
    || ((el.type === TYPE.select || el.type === TYPE.plural) && Object.values(el.options).some((o) => showsCount(o.value, name, pound && el.type === TYPE.select))));
}

const hasIcuNode = (els: MessageFormatElement[]): boolean => els.some((e) => e.type !== TYPE.literal && e.type !== TYPE.pound);

/**
 * Tries ICU first (strict tags, then tags-as-text for HTML with attributes); falls back to the
 * placeholder/tag tokenizer for i18next `{{x}}`, printf and other non-ICU strings.
 */
export function parseIcu(text: string): { ast?: MessageFormatElement[]; error?: string } {
  if (!text.includes('{')) return {}; // i18next `{{x}}` fails ICU parsing and falls through to the tokenizer
  try { return { ast: parse(text, { captureLocation: true }) }; } catch (e) {
    try { return { ast: parse(text, { captureLocation: true, ignoreTag: true }) }; } catch {
      return { error: (e as Error).message };
    }
  }
}

export function messageShape(text: string): MessageShape {
  const state = { slot: 0 };
  const plurals: PluralUse[] = [];
  const { ast, error } = parseIcu(text);
  if (ast) return { ...walk(ast, state, plurals), icu: hasIcuNode(ast), plurals };
  const out = { placeholders: new Map() as Counts, tags: new Map() as Counts };
  scanText(text, out, state);
  return { ...out, icu: false, icuError: error, plurals };
}

/** Multiset difference: tokens whose count in `a` exceeds the count in `b`, with the shortfall. */
export function countDiff(a: Counts, b: Counts): string[] {
  const out: string[] = [];
  for (const [k, v] of a) for (let i = b.get(k) ?? 0; i < v; i++) out.push(k);
  return out.sort();
}
