// Phase 4 T18: resource consistency beyond validateResources (which stays unchanged, so the frozen Stage 1 output does too).
// Definite structural errors are actionable; cross-locale differences that a language may legitimately need are review
// candidates (confidence below 0.5), never errors.
//   missing-other        a select/plural without `other` (formatjs throws when formatting it), where validate reports nothing
//   select-key-missing   a target's select lacks a source key: that value falls back to `other` (review)
//   select-key-extra     a target's select adds keys (gender, regional forms) the source never passes (review)
//   placeholder-inconsistent  a key absent from the base whose targets disagree on placeholders (review)
// Also missingKeyHint: where a missing key belongs in the target file (T16 evidence).
import { createFinding, type Finding, type Severity } from '@l10n/core';
import { parse, TYPE, type MessageFormatElement } from '@formatjs/icu-messageformat-parser';
import { messageShape } from './placeholders.ts';
import type { Entry, ResourceFile } from './parse.ts';

const DETECTOR = 'resources/consistency@1';
type Choice = { name: string; kind: 'select' | 'plural' | 'selectordinal'; keys: string[] };

function parseLoose(v: string): MessageFormatElement[] | undefined {
  if (!v.includes('{')) return undefined;
  for (const ignoreTag of [false, true]) { try { return parse(v, { requiresOtherClause: false, ignoreTag }); } catch { /* next */ } }
  return undefined;
}
/** Every select/plural in a message, depth first, in source order. */
function choices(els: MessageFormatElement[] | undefined, out: Choice[] = []): Choice[] {
  for (const el of els ?? []) {
    if (el.type === TYPE.select || el.type === TYPE.plural) {
      out.push({ name: el.value, kind: el.type === TYPE.select ? 'select' : el.pluralType === 'ordinal' ? 'selectordinal' : 'plural', keys: Object.keys(el.options) });
      for (const o of Object.values(el.options)) choices(o.value, out);
    } else if (el.type === TYPE.tag) choices(el.children, out);
  }
  return out;
}
const strictIcu = (v: string) => { const s = messageShape(v); return s.icu && !s.icuError; };

export interface ConsistencyInput { groups: { base: ResourceFile; targets: ResourceFile[] }[]; application: string }

export function checkConsistency({ groups, application }: ConsistencyInput): Finding[] {
  const out: Finding[] = [];
  const emit = (sub: string, file: ResourceFile, e: Entry, f: { severity: Severity; confidence: number; description: string; expected: string; actual: string; data: object; fpKey: string; refs?: string[] }) =>
    out.push(createFinding({
      application, category: 'resource', subcategory: sub, method: 'deterministic', detector: DETECTOR, locale: file.locale ?? 'und', page: file.path, element: e.key,
      severity: f.severity, confidence: f.confidence, description: f.description, expected: f.expected, actual: f.actual, fingerprintKey: f.fpKey,
      evidence: [{ kind: 'file', summary: f.description, data: { check: `resource/${sub}`, line: e.line, ...f.data } }],
      sourceRefs: [`${file.path}:${e.line ?? 1}`, ...(f.refs ?? [])],
    }));
  const seenOther = new Set<string>();
  for (const { base, targets } of groups) {
    const baseBy = new Map(base.entries.map((e) => [e.key, e]));
    // missing-other: validateResources already reports ARB files and targets whose source is valid ICU (icu-syntax).
    for (const [file, isBase] of [[base, true], ...targets.map((t) => [t, false] as const)] as const) {
      if (file.format === 'arb') continue;
      for (const e of file.entries) {
        const src = baseBy.get(e.key);
        if (!isBase && src && strictIcu(src.value)) continue;
        for (const c of choices(parseLoose(e.value))) {
          const sig = `${file.path}|${e.key}|${c.name}|${c.kind}`;
          if (c.keys.includes('other') || seenOther.has(sig)) continue;
          seenOther.add(sig);
          emit('missing-other', file, e, { severity: 'major', confidence: 0.95, fpKey: `${c.name}|${c.kind}`,
            description: `{${c.name}, ${c.kind}} in "${e.key}" has no "other" branch, which ICU requires: formatting it fails or shows nothing for any other value`,
            expected: `${c.kind} with an "other" branch`, actual: `branches: ${c.keys.join(', ')}`, data: { argument: c.name, kind: c.kind, keys: c.keys } });
        }
      }
    }
    // select key parity, per target, against the base's message (same argument, same position among its selects).
    for (const t of targets) for (const e of t.entries) {
      const src = baseBy.get(e.key);
      if (!src || src.value === e.value) continue;
      const sc = choices(parseLoose(src.value)).filter((c) => c.kind === 'select'), tc = choices(parseLoose(e.value)).filter((c) => c.kind === 'select');
      const nth = new Map<string, number>();
      for (const c of tc) {
        const i = nth.get(c.name) ?? 0;
        nth.set(c.name, i + 1);
        const s = sc.filter((x) => x.name === c.name)[i];
        if (!s || !c.keys.includes('other') || !s.keys.includes('other')) continue; // no counterpart (placeholder-mismatch's case) or missing-other's case
        const missing = s.keys.filter((k) => k !== 'other' && !c.keys.includes(k)), extra = c.keys.filter((k) => !s.keys.includes(k));
        const refs = [`${base.path}:${src.line ?? 1}`];
        const data = { argument: c.name, sourceKeys: s.keys, targetKeys: c.keys, base: base.path };
        if (missing.length) emit('select-key-missing', t, e, { severity: 'minor', confidence: 0.4, fpKey: `${c.name}|${i}|missing`, refs, data: { ...data, missing },
          description: `{${c.name}, select} in "${e.key}" lacks the source key(s) ${missing.join(', ')}; those values fall back to "other" (fine if ${t.locale} needs no distinction there; needs review)`,
          expected: s.keys.join(', '), actual: c.keys.join(', ') });
        if (extra.length) emit('select-key-extra', t, e, { severity: 'info', confidence: 0.3, fpKey: `${c.name}|${i}|extra`, refs, data: { ...data, extra },
          description: `{${c.name}, select} in "${e.key}" adds key(s) ${extra.join(', ')} the source does not have; reached only if the app passes those values (often a legitimate gender or regional form; needs review)`,
          expected: s.keys.join(', '), actual: c.keys.join(', ') });
      }
    }
    // Keys missing from the base: the targets can only be compared with each other.
    const orphans = new Map<string, { t: ResourceFile; e: Entry; sig: string }[]>();
    for (const t of targets) for (const e of t.entries) {
      if (baseBy.has(e.key) || e.pluralCategory) continue;
      const sig = JSON.stringify([...messageShape(e.value).placeholders].sort());
      orphans.set(e.key, [...(orphans.get(e.key) ?? []), { t, e, sig }]);
    }
    for (const [key, list] of orphans) {
      const votes = new Map<string, number>();
      for (const x of list) votes.set(x.sig, (votes.get(x.sig) ?? 0) + 1);
      const ranked = [...votes].sort((a, b) => b[1] - a[1]);
      if (ranked.length < 2 || ranked[0][1] < 2 || ranked[0][1] === ranked[1][1]) continue; // no clear majority
      for (const x of list) if (x.sig !== ranked[0][0]) emit('placeholder-inconsistent', x.t, x.e, { severity: 'minor', confidence: 0.4, fpKey: key,
        description: `"${key}" is not in the base file, and its placeholders here differ from ${ranked[0][1]} other target(s) (needs review)`,
        expected: ranked[0][0], actual: x.sig, data: { majority: JSON.parse(ranked[0][0]), here: JSON.parse(x.sig), agreeing: ranked[0][1] } });
    }
  }
  return out;
}

/** Where a key missing from `target` belongs: after the nearest preceding base key the target has (its line), else the top. */
export function missingKeyHint(base: ResourceFile, target: ResourceFile, key: string): { after?: string; line: number } {
  const keys = [...new Set(base.entries.map((e) => e.key))];
  const lines = new Map<string, number>();
  for (const e of target.entries) if (e.line !== undefined) lines.set(e.key, Math.max(lines.get(e.key) ?? 0, e.line));
  for (let i = keys.indexOf(key) - 1; i >= 0; i--) { const l = lines.get(keys[i]); if (l !== undefined) return { after: keys[i], line: l + 1 }; }
  return { line: 1 };
}
