// Deterministic glossary (no AI): required target terms and do-not-translate terms, matched with fixed rules.
// Inflection, plurals and compounds are never guessed; every accepted variant is listed in the glossary.
import { parse as parseJsonAst, type AnyNode, type ObjectNode } from '@humanwhocodes/momoa';
import type { Severity } from '@l10n/core';
import { canonicalLocale, isKnownLocale, langOf, type ParseProblem } from './parse.ts';
import { compileMessage, normText } from './render-map.ts';

export interface GlossaryTerm {
  source: string; line: number;
  /** Canonical locale (or bare language) → accepted target variants. */
  targets: Map<string, string[]>;
  doNotTranslate: boolean; caseSensitive: boolean; severity?: Severity;
}
export interface Glossary { path: string; sourceLocale: string; terms: GlossaryTerm[] }

export const MAX_GLOSSARY_CHARS = 1024 * 1024;
const MAX_TERMS = 5000, MAX_TERM_CHARS = 200;
const SEVERITIES = new Set(['critical', 'major', 'minor', 'info']);
const TERM_FIELDS = new Set(['source', 'targets', 'doNotTranslate', 'caseSensitive', 'severity']);

/** `{ version: 1, sourceLocale, terms: [...] }`. Never throws; bad terms are dropped and reported as problems. */
export function parseGlossary(path: string, text: string): { glossary: Glossary; problems: ParseProblem[] } {
  const glossary: Glossary = { path, sourceLocale: 'und', terms: [] };
  const problems: ParseProblem[] = [];
  const bad = (node: AnyNode | undefined, message: string, kind: ParseProblem['kind'] = 'syntax') => { problems.push({ kind, message, line: node?.loc.start.line }); };
  if (text.length > MAX_GLOSSARY_CHARS) return { glossary, problems: [{ kind: 'unsafe', message: `Glossary exceeds ${MAX_GLOSSARY_CHARS} characters; not parsed` }] };
  let body: AnyNode;
  try { body = parseJsonAst(text.replace(/^﻿/, ''), { mode: 'json' }).body; } catch (e) {
    return { glossary, problems: [{ kind: 'syntax', message: (e as Error).message, line: (e as { line?: number }).line }] };
  }
  /** Members as a Map (so `__proto__` is never a property); duplicate, `__proto__` and unknown names are problems. */
  const members = (node: ObjectNode, allowed?: Set<string>) => {
    const m = new Map<string, AnyNode>();
    for (const { name, value } of node.members) {
      const n = (name as { value: string }).value;
      if (n === '__proto__') bad(name, 'Field "__proto__" is not allowed', 'unsafe');
      else if (m.has(n)) bad(name, `Duplicate field "${n}"`, 'duplicate-key');
      else if (allowed && !allowed.has(n)) bad(name, `Unknown field "${n}"`);
      else m.set(n, value);
    }
    return m;
  };
  /** NFC, whitespace collapsed, 1–200 characters. */
  const term = (node: AnyNode | undefined, what: string): string | undefined => {
    if (node?.type !== 'String') { bad(node ?? body, `${what} must be a string`); return undefined; }
    const s = normText(node.value);
    if (!s.length || s.length > MAX_TERM_CHARS) { bad(node, `${what} must be 1–${MAX_TERM_CHARS} characters`); return undefined; }
    return s;
  };
  if (body.type !== 'Object') { bad(body, 'Glossary root must be an object'); return { glossary, problems }; }
  const root = members(body, new Set(['version', 'sourceLocale', 'terms']));
  const version = root.get('version'), src = root.get('sourceLocale'), terms = root.get('terms');
  const ok = version?.type === 'Number' && version.value === 1;
  if (!ok) bad(version ?? body, 'version must be 1');
  if (src?.type !== 'String' || !isKnownLocale(src.value)) bad(src ?? body, 'sourceLocale must be a known BCP 47 locale');
  if (terms?.type !== 'Array') bad(terms ?? body, 'terms must be an array');
  // Unknown root fields are reported but do not void the terms; a bad version, locale or terms list does.
  if (!ok || src?.type !== 'String' || !isKnownLocale(src.value) || terms?.type !== 'Array') return { glossary, problems };
  glossary.sourceLocale = canonicalLocale(src.value)!;
  if (terms.elements.length > MAX_TERMS) bad(terms, `More than ${MAX_TERMS} terms; the rest are ignored`, 'unsafe');
  const seen = new Map<string, number>();
  for (const { value: node } of terms.elements.slice(0, MAX_TERMS)) {
    if (node.type !== 'Object') { bad(node, 'A term must be an object'); continue; }
    const before = problems.length;
    const f = members(node, TERM_FIELDS);
    const source = term(f.get('source'), 'source');
    const flag = (name: string) => { const v = f.get(name); if (v && v.type !== 'Boolean') bad(v, `${name} must be true or false`); return v?.type === 'Boolean' && v.value; };
    const doNotTranslate = flag('doNotTranslate'), caseSensitive = flag('caseSensitive');
    const sev = f.get('severity');
    if (sev && (sev.type !== 'String' || !SEVERITIES.has(sev.value))) bad(sev, 'severity must be critical, major, minor or info');
    const targets = new Map<string, string[]>();
    const tn = f.get('targets');
    if (tn && tn.type !== 'Object') bad(tn, 'targets must be an object of locale → term(s)');
    else if (tn) for (const [loc, v] of members(tn)) {
      if (!isKnownLocale(loc)) { bad(v, `Unknown locale "${loc}" in targets`); continue; }
      const list = v.type === 'Array' ? v.elements.map((x) => term(x.value, `targets.${loc}`)) : [term(v, `targets.${loc}`)];
      if (!list.length) bad(v, `targets.${loc} is empty`);
      targets.set(canonicalLocale(loc)!, list.filter((x): x is string => !!x));
    }
    if (problems.length > before || !source) continue; // a term with any problem is dropped whole
    const norm = source.toLocaleLowerCase(glossary.sourceLocale);
    const first = seen.get(norm);
    if (first !== undefined) { bad(node, `Duplicate term "${source}" (first at line ${first})`, 'duplicate-key'); continue; }
    seen.set(norm, node.loc.start.line);
    glossary.terms.push({ source, line: node.loc.start.line, targets, doNotTranslate, caseSensitive, ...(sev?.type === 'String' && { severity: sev.value as Severity }) });
  }
  return { glossary, problems };
}

/** The text a reader sees: ICU literal text of every branch, tokens removed, NFC, whitespace collapsed. */
export const glossaryText = (value: string) => normText(compileMessage(value, false).map((t) => t.join(' ')).join(' '));

const SUBSTRING_SCRIPTS = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Myanmar}]/u;
const escape = (RegExp as unknown as { escape(s: string): string }).escape; // Node 24; not in the es2024 lib types
const lower = (s: string, locale: string) => { try { return s.toLocaleLowerCase(locale); } catch { return s.toLowerCase(); } };
const boundaryCache = new Map<string, RegExp>();
/** `needle` as a whole word (Unicode letters/marks/digits around it end the match), or a substring for scripts without spaces. */
function wordRe(needle: string): RegExp {
  let re = boundaryCache.get(needle);
  if (!re) boundaryCache.set(needle, (re = new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])${escape(needle)}(?![\\p{L}\\p{M}\\p{N}])`, 'gu')));
  return re;
}
function contains(text: string, needle: string, locale: string, caseSensitive: boolean): boolean {
  if (!caseSensitive) { text = lower(text, locale); needle = lower(needle, locale); }
  if (SUBSTRING_SCRIPTS.test(needle)) return text.includes(needle);
  const re = wordRe(needle);
  re.lastIndex = 0;
  return re.test(text);
}

export interface GlossaryMiss { term: GlossaryTerm; expected: string[] }
/** Terms the source text uses whose required target form (verbatim for do-not-translate) the target text lacks. */
export function checkGlossary(g: Glossary, sourceText: string, targetText: string, targetLocale: string | undefined): GlossaryMiss[] {
  const out: GlossaryMiss[] = [];
  const loc = targetLocale ?? 'und';
  for (const term of g.terms) {
    if (!contains(sourceText, term.source, g.sourceLocale, term.caseSensitive)) continue;
    if (term.doNotTranslate) {
      if (!contains(targetText, term.source, loc, true)) out.push({ term, expected: [term.source] });
      continue;
    }
    const expected = term.targets.get(loc) ?? term.targets.get(langOf(targetLocale) ?? '');
    if (expected?.length && !expected.some((x) => contains(targetText, x, loc, term.caseSensitive))) out.push({ term, expected });
  }
  return out;
}

/** `text` with every do-not-translate term (verbatim, whole word) blanked: the explicit exception for identical-to-source. */
export function withoutDoNotTranslate(g: Glossary | undefined, text: string): string {
  for (const t of g?.terms ?? []) if (t.doNotTranslate) text = SUBSTRING_SCRIPTS.test(t.source) ? text.replaceAll(t.source, ' ') : text.replace(wordRe(t.source), ' ');
  return text;
}
