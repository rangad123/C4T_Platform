import { createFinding, type Finding, type Severity } from '@l10n/core';
import type { Entry, ResourceFile } from './parse.ts';
import { isKnownLocale, canonicalLocale, langOf, MAX_INPUT_CHARS, type ParseProblem } from './parse.ts';
import { countDiff, messageShape, TOKEN_RE, type MessageShape } from './placeholders.ts';
import { checkGlossary, glossaryText, withoutDoNotTranslate, type Glossary } from './glossary.ts';
import { bidiIssues, isRtlLocale } from './bidi.ts';

export const CHECKS = {
  'resource/invalid-syntax': 'critical',
  'resource/unsafe-input': 'critical',
  'resource/duplicate-key': 'major',
  'resource/missing-key': 'major',
  'resource/extra-key': 'minor',
  'resource/empty-value': 'major',
  'resource/identical-to-source': 'minor',
  'resource/fuzzy': 'minor',
  'resource/placeholder-mismatch': 'major',
  'resource/tag-mismatch': 'major',
  'resource/icu-syntax': 'critical',
  'resource/plural-missing': 'major',
  'resource/plural-extra': 'minor',
  'resource/locale-invalid': 'major',
  'resource/locale-noncanonical': 'info',
  'resource/reference-mismatch': 'info',
  'resource/glossary-term': 'minor',
  'resource/bidi-isolation': 'info', // T29 review candidate; opt-in (ValidateOptions.bidiIsolation)
} as const satisfies Record<string, Severity>;
export type CheckId = keyof typeof CHECKS;

/**
 * The full key set of the message set, given explicitly by the caller (never inferred). It is the only way to see a
 * key missing from both sides of a bilingual file. `values` (the reference's own messages) are used as the source text
 * of a symbolic-key base (PO/XLIFF whose source text is the key itself, e.g. msgid "cart.count").
 */
export interface Reference { path: string; keys: string[]; values?: Entry[] }

export interface ValidateOptions {
  /** Per-check severity override; 'off' disables the check. */
  severity?: Partial<Record<CheckId, Severity | 'off'>>;
  /** Values allowed to equal the source (brand names, "OK"...). */
  untranslatedAllowlist?: string[];
  reference?: Reference;
  /** From parseGlossary; its sourceLocale must be the base's language (a PO source has none and is assumed to match). */
  glossary?: Glossary;
  /** T29: report unisolated LTR content in RTL targets as review candidates. Off by default (Stage 1 output stays frozen). */
  bidiIsolation?: boolean;
}

/** (a) The monolingual base of the same message set (or any parsed file), with its messages. */
export const referenceFrom = (file: ResourceFile): Reference => ({ path: file.path, keys: [...new Set(file.entries.map((e) => e.key))], values: file.entries });
/** (b) Union of the files' keys. Cannot see a key that is missing from every file. */
export const unionKeys = (files: ResourceFile[]): Reference => ({ path: [...new Set(files.map((f) => f.path))].join(', '), keys: [...new Set(files.flatMap((f) => f.entries.map((e) => e.key)))] });
/** (c) An explicit key list, one key per line (blank lines ignored), with the resource size cap. */
export function parseKeyList(path: string, text: string): { reference?: Reference; problems: ParseProblem[] } {
  if (text.length > MAX_INPUT_CHARS) return { problems: [{ kind: 'unsafe', message: `Input exceeds ${MAX_INPUT_CHARS} characters; not parsed` }] };
  return { reference: { path, keys: [...new Set(text.replace(/^﻿/, '').split(/\r?\n/).filter((k) => k.trim()))] }, problems: [] };
}
export interface ValidateInput { base: ResourceFile; targets: ResourceFile[]; application: string; options?: ValidateOptions }

const DETECTOR = 'resources/validate@1';
const PROBLEM_CHECK = { syntax: 'resource/invalid-syntax', 'duplicate-key': 'resource/duplicate-key', unsafe: 'resource/unsafe-input' } as const;

/** Integers 0..1000 per category, cached per locale+type. */
const witnessCache = new Map<string, Map<string, number[]>>();
function integerWitnesses(locale: string, type: Intl.PluralRuleType): Map<string, number[]> {
  const k = `${locale}|${type}`;
  let w = witnessCache.get(k);
  if (!w) {
    w = new Map();
    const r = new Intl.PluralRules(locale, { type });
    for (let n = 0; n <= 1000; n++) { const c = r.select(n); w.set(c, [...(w.get(c) ?? []), n]); }
    witnessCache.set(k, w);
  }
  return w;
}

/** Integers 0..1000 that `category` covers in `locale`; [] when unknown. */
function coveredIntegers(locale: string | undefined, type: Intl.PluralRuleType, category: string): number[] {
  if (!locale) return [];
  try { return integerWitnesses(locale, type).get(category) ?? []; } catch { return []; }
}
const baseEntry = (bes: Entry[], e: Entry) => bes.find((x) => x.pluralCategory === e.pluralCategory) ?? bes.find((x) => x.pluralCategory === 'other') ?? bes[0];
const WORD_RE = /\p{L}[\p{L}\p{M}\p{N}'’.-]*/gu;

export function validateResources({ base, targets, application, options = {} }: ValidateInput): Finding[] {
  const out: Finding[] = [];
  const allow = new Set(options.untranslatedAllowlist ?? []);
  const emit = (id: CheckId, file: ResourceFile, f: { key?: string; line?: number; description: string; expected: string; actual: string; data?: unknown; refs?: string[]; severity?: Severity; confidence?: number; fpKey?: string; groupKey?: string }) => {
    const severity = options.severity?.[id] ?? f.severity ?? CHECKS[id];
    if (severity === 'off') return;
    out.push(createFinding({
      application, category: 'resource', subcategory: id.slice('resource/'.length), method: 'deterministic', detector: DETECTOR,
      locale: file.locale ?? 'und', page: file.path, element: f.key, severity, confidence: f.confidence ?? 1,
      description: f.description, expected: f.expected, actual: f.actual,
      evidence: [{ kind: 'file', summary: f.description, data: { check: id, ...(f.data as object) } }],
      sourceRefs: [`${file.path}:${f.line ?? 1}`, ...(f.refs ?? [])],
      fingerprintKey: f.fpKey, groupKey: f.groupKey,
    }));
  };
  const shapes = new Map<string, MessageShape>();
  const shape = (v: string) => { let s = shapes.get(v); if (!s) shapes.set(v, (s = messageShape(v))); return s; };

  // ---- file-level checks (base and targets)
  const seenProblems = new Set<string>();
  // Targets first: a problem shared by a bilingual file's source+target is reported under the target's locale.
  for (const file of [...targets, base]) {
    for (const p of file.problems) {
      const sig = `${file.path}|${p.line}|${p.message}`;
      if (seenProblems.has(sig)) continue; // bilingual/CSV files share one problem list
      seenProblems.add(sig);
      emit(PROBLEM_CHECK[p.kind], file, { key: p.key, line: p.line, description: p.message, expected: 'Well-formed, unambiguous resource', actual: p.message, fpKey: `${p.line}|${p.message}` });
    }
    checkLocale(file, emit);
    checkPlurals(file, shape, emit);
    if (file.format === 'arb') for (const e of file.entries) {
      const s = shape(e.value);
      if (s.icuError) emit('resource/icu-syntax', file, { key: e.key, line: e.line, description: `Invalid ICU message: ${s.icuError}`, expected: 'Valid ICU MessageFormat', actual: e.value });
    }
  }

  // ---- comparison checks
  const byKey = (f: ResourceFile) => { const m = new Map<string, Entry[]>(); for (const e of f.entries) m.set(e.key, [...(m.get(e.key) ?? []), e]); return m; };
  const baseMap = byKey(base);
  const baseLang = langOf(base.locale);
  // key|category -> languages whose target kept the source text; null once another-language target differs.
  const kept = new Map<string, Set<string> | null>();
  for (const t of targets) {
    const lang = langOf(t.locale);
    if (!lang || lang === baseLang) continue;
    for (const e of t.entries) {
      const bes = baseMap.get(e.key);
      const k = `${e.key}|${e.pluralCategory ?? ''}`;
      if (!bes || !e.value.trim() || kept.get(k) === null) continue;
      kept.set(k, e.value === baseEntry(bes, e).value ? (kept.get(k) ?? new Set()).add(lang) : null);
    }
  }

  // ---- explicit reference catalogue
  const ref = options.reference;
  let refKeys: Set<string> | undefined; // set only when the reference passes the mismatch guard
  let refMap: Map<string, Entry[]> | undefined;
  // A bilingual file's base is its source side (no or another locale): report under the target, like parse problems.
  const owner = ((base.format === 'po' || base.format === 'xliff') && targets.find((t) => t.path === base.path)) || base;
  if (ref && baseMap.size) {
    const keys = new Set(ref.keys);
    const shared = [...baseMap.keys()].filter((k) => keys.has(k)).length;
    if (shared * 2 < baseMap.size) {
      // Anti-cascade (as railsRootLocale): a reference keyed differently (e.g. PO keyed by English msgids) is one finding.
      emit('resource/reference-mismatch', owner, {
        description: `Only ${shared} of ${baseMap.size} keys of ${base.path} are in the reference ${ref.path}; reference comparison skipped`,
        expected: 'At least 50% of the base keys in the reference', actual: `${shared}/${baseMap.size}`, data: { reference: ref.path, shared, baseKeys: baseMap.size }, fpKey: ref.path,
      });
    } else {
      refKeys = keys;
      if (ref.values) refMap = byKey({ ...base, entries: ref.values });
      for (const [key, es] of baseMap) if (!keys.has(key)) emit('resource/extra-key', owner, { key, line: es[0].line, description: `Key "${key}" is not in the reference ${ref.path}`, expected: '(absent)', actual: es[0].value, data: { reference: ref.path } });
    }
  }
  const gl = options.glossary && (!base.locale || langOf(base.locale) === langOf(options.glossary.sourceLocale)) ? options.glossary : undefined;
  const texts = new Map<string, string>();
  const gText = (v: string) => { let s = texts.get(v); if (s === undefined) texts.set(v, (s = glossaryText(v))); return s; };

  for (const t of targets) {
    const tMap = byKey(t);
    const sameLang = baseLang !== undefined && baseLang === langOf(t.locale);
    for (const [key, es] of baseMap) if (!tMap.has(key)) emit('resource/missing-key', t, { key, line: undefined, description: `Key "${key}" is missing`, expected: es[0].value, actual: '(missing)', refs: [`${base.path}:${es[0].line ?? 1}`] });
    for (const [key, es] of tMap) if (!baseMap.has(key)) emit('resource/extra-key', t, { key, line: es[0].line, description: `Key "${key}" is not in the base file`, expected: '(absent)', actual: es[0].value });
    if (refKeys) for (const key of refKeys) {
      if (baseMap.has(key) || tMap.has(key)) continue;
      const r = refMap?.get(key)?.[0];
      emit('resource/missing-key', t, {
        key, description: `Key "${key}" of the reference ${ref!.path} is missing from both ${base.path} and this file`,
        expected: r?.value ?? '(present)', actual: '(missing)', data: { reference: ref!.path }, refs: r ? [`${ref!.path}:${r.line ?? 1}`] : [],
      });
    }
    for (const [key, tes] of tMap) {
      const bes = baseMap.get(key);
      if (!bes) continue;
      // Symbolic-key source (the source text is the key itself, e.g. msgid "cart.count"): compare placeholders and
      // plurals with the reference message instead. Real source text is never replaced.
      const id = key.slice(key.indexOf('\u0004') + 1);
      const srcs = refMap?.get(key) && bes.some((x) => x.value === id) ? refMap.get(key)! : bes;
      for (const e of tes) {
        const b = baseEntry(bes, e);
        const s = baseEntry(srcs, e);
        const refs = [`${base.path}:${b.line ?? 1}`];
        const cat = e.pluralCategory ? ` [${e.pluralCategory}]` : '';
        const fpKey = e.pluralCategory ?? String(e.meta?.pluralIndex ?? '');
        if (e.meta?.fuzzy) emit('resource/fuzzy', t, { key, line: e.line, description: `Translation of "${key}" is marked fuzzy (ignored at runtime by gettext)`, expected: 'Reviewed translation', actual: e.value, refs, fpKey });
        if (!e.value.trim()) {
          if (b.value.trim()) emit('resource/empty-value', t, { key, line: e.line, description: `Empty translation for "${key}"${cat}`, expected: b.value, actual: e.value, refs, fpKey });
          continue;
        }
        // Explicit config only: do-not-translate glossary terms are not counted, so a brand-only string is not reported.
        const words = withoutDoNotTranslate(gl, e.value.replace(TOKEN_RE, '').replace(/\{[^{}]*\}/g, '')).match(WORD_RE) ?? [];
        if (!sameLang && e.value === b.value && !allow.has(e.value) && words.length && !e.meta?.noTranslate && !b.meta?.noTranslate) {
          // Weak evidence that the text was kept on purpose (names, loanwords, cognates) only downgrades
          // the finding to info/needs-review; it never suppresses it ("Save" copied everywhere is a real
          // defect). Only an explicit "do not translate" note / translate="no" / allowlist skips it.
          const langs = kept.get(`${key}|${e.pluralCategory ?? ''}`)?.size ?? 0;
          const hints = [
            langs >= 2 && `kept identical in all ${langs} target languages`,
            words.length === 1 && 'a single word, often a loanword or cognate',
            words.length > 1 && words.every((w) => /^\p{Lu}/u.test(w)) && 'every word capitalized, like a name',
          ].filter((h): h is string => !!h);
          emit('resource/identical-to-source', t, {
            key, line: e.line, expected: 'Translated text', actual: e.value, refs, fpKey, data: { hints },
            ...(hints.length
              ? { severity: 'info' as const, confidence: hints.length > 1 ? 0.2 : 0.3, description: `"${key}"${cat} is identical to the source but may be intentional (${hints.join('; ')}); needs human/AI review` }
              : { confidence: 0.6, description: `"${key}"${cat} is identical to the source (likely untranslated)` }),
          });
        }
        if (gl && !e.meta?.noTranslate && !b.meta?.noTranslate) for (const { term, expected } of checkGlossary(gl, gText(s.value), gText(e.value), t.locale)) {
          emit('resource/glossary-term', t, {
            key, line: e.line, refs: [...refs, `${gl.path}:${term.line}`], fpKey: `${fpKey}|${term.source}`, severity: term.severity, confidence: 0.9,
            description: term.doNotTranslate ? `"${key}"${cat} must keep the do-not-translate term "${term.source}" verbatim` : `"${key}"${cat} does not use the glossary term for "${term.source}" (${expected.join(' | ')})`,
            expected: expected.join(' | '), actual: e.value, data: { term: term.source, expected, doNotTranslate: term.doNotTranslate, glossary: gl.path },
          });
        }
        const srcRefs = s === b ? refs : [...refs, `${ref!.path}:${s.line ?? 1}`];
        const sb = shape(s.value), st = shape(e.value);
        if (st.icuError && (t.format === 'arb' || (sb.icu && !sb.icuError))) {
          // ARB errors were already reported by the file-level check
          if (t.format !== 'arb') emit('resource/icu-syntax', t, { key, line: e.line, description: `Invalid ICU message: ${st.icuError}`, expected: 'Valid ICU MessageFormat (as in source)', actual: e.value, refs: srcRefs, fpKey });
          continue; // a broken message has no reliable placeholder/tag structure to compare
        }
        // A plural form for exactly one number (en/de "one" = 1, ar "two" = 2) may omit the count ("One file"),
        // so only its additions count. A form covering several integers (ru "one" = 1, 21, 31..., fr "one" = 0, 1)
        // must keep everything the source's "other" form shows.
        const plural = e.pluralCategory !== undefined && e.pluralCategory !== 'other';
        const lenient = plural && coveredIntegers(t.locale, e.meta?.pluralType === 'ordinal' ? 'ordinal' : 'cardinal', e.pluralCategory!).length <= 1;
        const sbMissing = plural ? shape(srcs.find((x) => x.pluralCategory === 'other')?.value ?? s.value) : sb;
        const union = (pick: (s: MessageShape) => Map<string, number>) => { const m = new Map<string, number>(); for (const x of srcs) for (const [k, v] of pick(shape(x.value))) m.set(k, Math.max(m.get(k) ?? 0, v)); return m; };
        for (const [id, pick, what] of [['resource/placeholder-mismatch', (s: MessageShape) => s.placeholders, 'placeholders'], ['resource/tag-mismatch', (s: MessageShape) => s.tags, 'tags']] as const) {
          const missing = lenient ? [] : countDiff(pick(sbMissing), pick(st));
          const added = countDiff(pick(st), plural ? union(pick) : pick(sb));
          if (missing.length || added.length) emit(id, t, {
            key, line: e.line, refs: srcRefs, fpKey,
            description: `${what === 'tags' ? 'Markup' : 'Placeholder'} mismatch in "${key}"${cat}: ${[missing.length ? `missing ${missing.join(' ')}` : '', added.length ? `unexpected ${added.join(' ')}` : ''].filter(Boolean).join('; ')}`,
            expected: s.value, actual: e.value, data: { missing, added },
          });
        }
        // Same rule inside ICU plurals: a branch without `#`/{n} is fine only if it covers one number.
        for (const p of st.plurals) {
          const bp = sb.plurals.find((x) => x.name === p.name && x.type === p.type);
          if (!bp || bp.countless.length === bp.keys.length) continue; // the source never shows the number
          const exact = new Set(p.keys.filter((k) => k.startsWith('=')).map((k) => Number(k.slice(1))));
          for (const k of p.countless) {
            const ints = k.startsWith('=') ? [] : coveredIntegers(t.locale, p.type, k).filter((n) => !exact.has(n));
            if (ints.length > 1) emit('resource/placeholder-mismatch', t, {
              key, line: e.line, refs: srcRefs, fpKey: `${fpKey}|${p.name}|${k}`, expected: s.value, actual: e.value,
              description: `Plural form "${k}" of {${p.name}} in "${key}" does not show the number, but ${t.locale} uses "${k}" for ${ints.slice(0, 3).join(', ')}, ...`,
              data: { missing: ['#'], added: [], category: k, integers: ints.slice(0, 10) },
            });
          }
        }
      }
    }
  }
  if (options.bidiIsolation) for (const t of targets) if (t.locale && isRtlLocale(t.locale)) for (const e of t.entries) {
    const issues = bidiIssues(e.value);
    if (issues.length) emit('resource/bidi-isolation', t, {
      key: e.key, line: e.line, confidence: 0.3, fpKey: e.pluralCategory ?? '', expected: 'LTR values wrapped in FSI…PDI (U+2068/U+2069) or <bdi>', actual: e.value, data: { issues },
      description: `"${e.key}" may reorder in ${t.locale}: ${issues.join('; ')}; needs review`,
    });
  }
  return out;
}

type Emit = (id: CheckId, file: ResourceFile, f: { key?: string; line?: number; description: string; expected: string; actual: string; data?: unknown; severity?: Severity; fpKey?: string; groupKey?: string }) => void;

function checkLocale(file: ResourceFile, emit: Emit) {
  const raw = file.localeRaw;
  if (!raw) return;
  if (!isKnownLocale(raw)) emit('resource/locale-invalid', file, { description: `Locale "${raw}" is not a valid BCP 47 tag for a known language`, expected: 'Valid BCP 47 locale (e.g. pt-BR)', actual: raw });
  else if (canonicalLocale(raw) !== raw) emit('resource/locale-noncanonical', file, { description: `Locale "${raw}" is not in canonical BCP 47 form`, expected: canonicalLocale(raw)!, actual: raw });
}

function checkPlurals(file: ResourceFile, shape: (v: string) => MessageShape, emit: Emit) {
  if (!file.locale) return;
  try { new Intl.PluralRules(file.locale); } catch { return; }
  const report = (key: string, line: number | undefined, type: Intl.PluralRuleType, present: Set<string>, exact: Set<number>, where: string) => {
    // One message's plural set is incomplete/incorrect: its per-category findings share that cause.
    const groupKey = `${file.path}|${file.locale}|${where}`;
    const all = new Intl.PluralRules(file.locale, { type }).resolvedOptions().pluralCategories as string[];
    const witnesses = integerWitnesses(file.locale!, type);
    for (const c of all) {
      if (present.has(c)) continue;
      const ints = witnesses.get(c) ?? [];
      const uncovered = ints.filter((n) => !exact.has(n));
      // gettext plural() only ever sees integers, so a fraction-only category can't be expressed there.
      if (!uncovered.length && (ints.length || file.format === 'po')) continue;
      emit('resource/plural-missing', file, {
        key, line, fpKey: `${where}|${c}`, groupKey,
        severity: uncovered.length ? 'major' : 'minor',
        description: `${where} is missing plural category "${c}" required by ${file.locale}${uncovered.length ? ` (used for e.g. ${uncovered.slice(0, 3).join(', ')})` : ' (only reached by fractional/compact numbers)'}`,
        expected: all.join(', '), actual: [...present].join(', '), data: { category: c, integers: uncovered.slice(0, 10) },
      });
    }
    for (const c of present) {
      // i18next `_zero` is honoured for count === 0 in every language.
      if (all.includes(c) || (c === 'zero' && file.format === 'json')) continue;
      emit('resource/plural-extra', file, { key, line, fpKey: `${where}|${c}`, groupKey, description: `${where} has plural category "${c}" that ${file.locale} never uses`, expected: all.join(', '), actual: [...present].join(', '), data: { category: c } });
    }
  };
  const groups = new Map<string, { line?: number; cats: Set<string>; ordinal: boolean }>();
  for (const e of file.entries) {
    if (e.pluralCategory) {
      const g = groups.get(e.key) ?? { line: e.line, cats: new Set<string>(), ordinal: e.meta?.pluralType === 'ordinal' };
      g.cats.add(e.pluralCategory);
      groups.set(e.key, g);
    }
    for (const p of shape(e.value).plurals) {
      const exact = new Set(p.keys.filter((k) => k.startsWith('=')).map((k) => Number(k.slice(1))));
      report(e.key, e.line, p.type, new Set(p.keys.filter((k) => !k.startsWith('='))), exact, `"${e.key}" {${p.name}}`);
    }
  }
  for (const [key, g] of groups) report(key, g.line, g.ordinal ? 'ordinal' : 'cardinal', g.cats, new Set(), `"${key}"`);
}
