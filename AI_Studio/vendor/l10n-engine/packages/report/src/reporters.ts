// Phase 4 T11: the JSON report envelope (the source of truth) and the Markdown, JUnit and SARIF views rendered from it.
// Untrusted page text is escaped for each format; artifact paths are POSIX paths relative to the report directory.
import { relative } from 'node:path';
import type { Log, ReportingDescriptor, Result } from 'sarif';
import { scopeKey, type Finding, type Severity } from '@l10n/core';
import { DETECTORS, detectorInfo } from './catalogue.ts';
import { REVIEW_CONFIDENCE, type BaselineEntry, type Comparison, type Policy, type Triage } from './verdict.ts';

export const TOOL = { name: 'l10n-scan', version: '0.1.0' } as const;

export type ReportedFinding = Finding & { triage: Triage };
export interface ScanReport {
  schemaVersion: 1;
  tool: typeof TOOL;
  scan: {
    target: string; startedAt: string; endedAt: string; config: Record<string, unknown>; environment: Record<string, unknown>;
    coverage: Record<string, unknown>; errors: string[];
  };
  verdict: {
    exitCode: 0 | 1 | 2; result: 'pass' | 'fail' | 'error' | 'baseline-updated'; policy: Policy & { reviewBelowConfidence: number };
    counts: { findings: number; bySeverity: Record<Severity, number>; review: number; failing: number; newFailures: number };
  };
  baseline?: { path: string; updated: boolean; new: number; existing: number; changed: Comparison['changed']; fixed: BaselineEntry[]; notRechecked: BaselineEntry[] };
  /** Scope keys (detector|locale|page[|viewport]) this scan checked: the JUnit cases, passes included. */
  checkedScopes: string[];
  findings: ReportedFinding[];
}

export interface ReportInput {
  findings: readonly Finding[]; comparison: Comparison; policy: Policy; exitCode: 0 | 1 | 2;
  scan: ScanReport['scan']; checkedScopes: Iterable<string>; baseline?: { path: string; updated: boolean };
  /** The directory the reports are written to: artifact paths become relative to it. */
  outDir: string;
}

const RANK: Record<Severity, number> = { critical: 0, major: 1, minor: 2, info: 3 };
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const order = (a: Finding, b: Finding) => RANK[a.severity] - RANK[b.severity] || cmp(a.detector, b.detector) || cmp(a.locale, b.locale)
  || cmp(a.page ?? '', b.page ?? '') || cmp(a.element ?? '', b.element ?? '') || cmp(a.fingerprint, b.fingerprint);
/** POSIX and relative to the report directory (relative inputs are relative to the working directory, like the explorer's). */
export const portablePath = (p: string, outDir: string) => relative(outDir, p).replaceAll('\\', '/');

export function buildReport(i: ReportInput): ScanReport {
  const findings = [...i.findings].sort(order).map((f) => ({ ...f, artifacts: f.artifacts.map((a) => portablePath(a, i.outDir)), triage: i.comparison.triage.get(f.fingerprint)! }));
  const bySeverity = { critical: 0, major: 0, minor: 0, info: 0 };
  for (const f of findings) bySeverity[f.severity]++;
  const t = findings.map((f) => f.triage);
  const newFailures = t.filter((x) => x.newFailure).length;
  return {
    schemaVersion: 1, tool: TOOL, scan: i.scan,
    verdict: {
      exitCode: i.exitCode, result: i.exitCode === 2 ? 'error' : i.baseline?.updated ? 'baseline-updated' : i.exitCode === 1 ? 'fail' : 'pass',
      policy: { ...i.policy, reviewBelowConfidence: REVIEW_CONFIDENCE },
      counts: { findings: findings.length, bySeverity, review: t.filter((x) => x.review).length, failing: t.filter((x) => x.failing).length, newFailures },
    },
    ...(i.baseline && { baseline: {
      ...i.baseline, new: t.filter((x) => x.baseline === 'new').length, existing: t.filter((x) => x.baseline === 'existing').length,
      changed: i.comparison.changed, fixed: i.comparison.fixed, notRechecked: i.comparison.notRechecked,
    } }),
    checkedScopes: [...new Set(i.checkedScopes)].sort(), findings,
  };
}

export const toJson = (r: ScanReport) => JSON.stringify(r, null, 2) + '\n';

// ---- Engines (T46) ----
/** The engine a page finding was measured in: another engine tags its viewport (T41), else Chromium. Resource findings have none. */
const engineOf = (f: Finding) => /@([a-z]+)$/.exec(f.viewport ?? '')?.[1] ?? (/^https?:\/\//i.test(f.page ?? '') ? 'chromium' : '');
interface EngineRow { engine: string; version: string; replay: string; explore: string; unavailable: string }
/** Per-engine coverage, only when the scan set `browsers` or a finding came from another engine: Chromium-only output is unchanged. */
function engines(r: ScanReport): { rows: EngineRow[]; risks: string[] } | undefined {
  const cov = r.scan.coverage as Record<string, any>, browsers: Record<string, string> = cov.browsers ?? {};
  const found = r.findings.map(engineOf).filter(Boolean);
  if (!cov.browsers && !found.some((e) => e !== 'chromium')) return undefined;
  // Names become CSS selectors and ids in the HTML filter: plain lowercase words only.
  const names = [...new Set([...Object.keys(browsers), ...found])].filter((e) => /^[a-z]+$/.test(e));
  const rows = names.map((e) => {
    const rp = cov[e === 'chromium' ? 'staticReplay' : `staticReplay@${e}`], x = e === 'chromium' ? cov : cov[`explore@${e}`];
    const unavailable = [...new Set([...(cov[`unavailable@${e}`] ?? []), ...(x?.unavailable ?? [])])].map(String).sort();
    return { engine: e, version: String(browsers[e] ?? 'unknown'), replay: rp ? `${rp.reproduced} of ${rp.findings} reproduced` : 'not run',
      explore: x?.actions !== undefined ? `${x.actions} actions` : 'not run', unavailable: unavailable.join(', ') || 'none' };
  });
  return { rows, risks: (cov.acceptedRisks ?? []).map(String) };
}
const ENGINE_HEAD = ['Engine', 'Version', 'Fixed-page replay', 'Exploration', 'Unavailable features'];

// ---- Markdown ----
const ENTITY: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '@': '&#64;' };
// Controls plus U+2028/U+2029 (built from code points: a literal would end the line in some editors).
const LINE_BREAKS = new RegExp(`[\\x00-\\x1f\\x7f${String.fromCharCode(0x2028, 0x2029)}]+`, 'g');
/** One line of untrusted text, safe in a table cell or list item: no HTML, links, emphasis, mentions or cell breaks. */
export function mdText(s: unknown, max = 160): string {
  let t = String(s ?? '').toWellFormed().replace(LINE_BREAKS, ' ').trim();
  if (t.length > max) t = `${t.slice(0, max - 1)}…`;
  return t.replace(/[&<>@]/g, (c) => ENTITY[c]).replace(/[\\`*_[\]|~]/g, '\\$&');
}
const where = (p?: string) => { if (!p) return ''; try { const u = new URL(p); return u.pathname + u.search; } catch { return p; } };
const ROWS = 100;

function table(fs: ReportedFinding[], withBaseline: boolean, eng = false): string[] {
  if (!fs.length) return ['None.'];
  const head = ['Severity', 'Confidence', ...(withBaseline ? ['Baseline'] : []), 'Detector', 'Locale', ...(eng ? ['Engine'] : []), 'Page', 'Element', 'Description'];
  const rows = fs.slice(0, ROWS).map((f) => [f.severity, String(f.confidence), ...(withBaseline ? [f.triage.baseline ?? ''] : []),
    mdText(f.detector.split('@')[0]), mdText(f.locale), ...(eng ? [engineOf(f)] : []), mdText(where(f.page) + (f.viewport ? ` @${f.viewport}` : ''), 80), mdText(f.element, 60), mdText(f.description)]);
  return [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${r.join(' | ')} |`),
    ...(fs.length > ROWS ? ['', `…and ${fs.length - ROWS} more in report.json.`] : [])];
}

export function toMarkdown(r: ScanReport): string {
  const v = r.verdict, c = v.counts;
  const title = { pass: 'PASS', fail: 'FAIL', error: 'ERROR (scan incomplete)', 'baseline-updated': 'BASELINE UPDATED' }[v.result];
  const why = v.exitCode === 2 ? `${r.scan.errors.length} execution or configuration error(s); findings below are incomplete.`
    : v.result === 'baseline-updated' ? 'The baseline was rewritten from this scan; nothing fails.'
    : c.newFailures ? `${c.newFailures} new build-failing finding(s).` : 'No new build-failing findings.';
  const failing = r.findings.filter((f) => f.triage.newFailure);
  const other = r.findings.filter((f) => !f.triage.newFailure && !f.triage.review);
  const review = r.findings.filter((f) => !f.triage.newFailure && f.triage.review);
  const b = r.baseline, eng = engines(r);
  const out = [
    `# Localization scan: ${title}`, '', `**Exit code ${v.exitCode}.** ${why}`, '',
    `- Target: ${mdText(r.scan.target, 300)}`,
    `- Run: ${r.scan.startedAt} to ${r.scan.endedAt}`,
    `- Policy: fails on ${v.policy.failOn} or worse at confidence ${v.policy.minConfidence} or more; review candidates (confidence below ${v.policy.reviewBelowConfidence}) never fail`,
    `- Baseline: ${b ? `${mdText(b.path)}${b.updated ? ' (updated by this run)' : ''}` : 'none (every finding counts as new)'}`, '',
    '| Findings | Critical | Major | Minor | Info | Review | New failures |', '|---|---|---|---|---|---|---|',
    `| ${c.findings} | ${c.bySeverity.critical} | ${c.bySeverity.major} | ${c.bySeverity.minor} | ${c.bySeverity.info} | ${c.review} | ${c.newFailures} |`, '',
  ];
  if (b) out.push(`Against the baseline: ${b.new} new, ${b.existing} existing, ${b.changed.length} changed, ${b.fixed.length} fixed, ${b.notRechecked.length} not re-checked.`, '');
  if (eng) out.push('## Engines', '', `| ${ENGINE_HEAD.join(' | ')} |`, `|${ENGINE_HEAD.map(() => '---').join('|')}|`,
    ...eng.rows.map((e) => `| ${Object.values(e).map((x) => mdText(x)).join(' | ')} |`), '',
    ...(eng.risks.length ? [`Accepted risks: ${eng.risks.map((x) => mdText(x)).join(', ')} (accepted by the user; see SECURITY_REVIEW.md).`, ''] : []));
  if (r.scan.errors.length) out.push('## Errors', '', ...r.scan.errors.map((e) => `- ${mdText(e, 300)}`), '');
  out.push('## New build-failing findings', '');
  if (!failing.length) out.push('None.', '');
  failing.forEach((f, n) => {
    const info = detectorInfo(f.detector);
    out.push(`### ${n + 1}. ${f.severity}: ${mdText(info?.title ?? f.detector)} (${mdText(f.subcategory)}), ${mdText(f.locale)}`, '',
      `- Page: ${mdText(f.page, 300)}${f.viewport ? ` at ${f.viewport}` : ''}`,
      ...(eng && engineOf(f) ? [`- Engine: ${engineOf(f)}`] : []),
      ...(f.element ? [`- Element: ${mdText(f.element, 200)}`] : []),
      `- ${mdText(f.description, 400)}`,
      `- Expected: ${mdText(f.expected, 300)}`, `- Actual: ${mdText(f.actual, 300)}`,
      `- Confidence ${f.confidence}, detector ${mdText(f.detector)}, ${f.triage.baseline ?? 'no baseline'}, fingerprint ${f.fingerprint}`,
      ...(f.sourceRefs.length ? [`- Source: ${f.sourceRefs.map((s) => mdText(s, 200)).join(', ')}`] : []),
      ...(f.reproduction.length ? ['- Reproduction:', ...f.reproduction.map((s, k) => `  ${k + 1}. ${mdText(s, 300)}`)] : []),
      ...f.artifacts.map((a) => `- Screenshot: [${mdText(a)}](${encodeURI(a)})`),
      ...(info ? [`- Fix: ${mdText(info.fix, 400)}`] : []), '');
  });
  out.push('## Other findings (not failing this build)', '', ...table(other, !!b, !!eng), '', '## Review candidates (never fail the build)', '', ...table(review, !!b, !!eng), '');
  if (b?.fixed.length) out.push('## Fixed since the baseline', '', '| Detector | Locale | Page | Element |', '|---|---|---|---|',
    ...b.fixed.map((e) => `| ${mdText(e.detector)} | ${mdText(e.locale)} | ${mdText(where(e.page), 80)} | ${mdText(e.element, 60)} |`), '');
  return out.join('\n');
}

// ---- JUnit ----
/** XML text and attribute escape; characters XML 1.0 cannot carry become U+FFFD. */
// Code points XML 1.0 cannot carry once lone surrogates are gone: C0 controls but tab/LF/CR, U+FFFE, U+FFFF (built from code points on purpose).
const cp = (...n: number[]) => String.fromCharCode(...n);
const NOT_XML = new RegExp(`[\\x00-\\x08\\x0b\\x0c\\x0e-\\x1f${cp(0xfffe, 0xffff)}]`, 'g');
export const xml = (s: unknown) => String(s ?? '').toWellFormed().replace(NOT_XML, cp(0xfffd))
  .replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[ch]!);
const line = (f: ReportedFinding) => `${f.severity} (confidence ${f.confidence}) ${f.subcategory}${f.element ? ` ${f.element}` : ''}: ${f.description}`;

/** A suite per locale and a case per checked detector × page (× viewport), passes included; failures = new build failures. */
export function toJunit(r: ScanReport): string {
  const cases = new Map<string, { detector: string; locale: string; page: string; viewport?: string; fs: ReportedFinding[] }>();
  const at = (k: string) => {
    if (!cases.has(k)) { const [detector, locale, ...rest] = k.split('|'); const vp = /^\d+x\d+(@[a-z]+)?$/.test(rest.at(-1) ?? '') && rest.length > 1 ? rest.pop() : undefined; cases.set(k, { detector, locale, page: rest.join('|'), viewport: vp, fs: [] }); }
    return cases.get(k)!;
  };
  for (const k of r.checkedScopes) at(k);
  for (const f of r.findings) at(scopeKey(f)).fs.push(f);
  const suites = new Map<string, string[]>();
  let tests = 0, failures = 0;
  for (const c of [...cases.values()].sort((a, b) => cmp(a.locale, b.locale) || cmp(a.page, b.page) || cmp(a.detector, b.detector) || cmp(a.viewport ?? '', b.viewport ?? ''))) {
    const fail = c.fs.filter((f) => f.triage.newFailure), rest = c.fs.filter((f) => !f.triage.newFailure);
    tests++; if (fail.length) failures++;
    const body = [
      ...(fail.length ? [`      <failure type="${xml(fail[0].severity)}" message="${xml(`${fail.length} new build-failing finding(s)`)}">${xml(fail.map(line).join('\n'))}</failure>`] : []),
      ...(rest.length || c.fs.some((f) => f.artifacts.length) ? [`      <system-out>${xml([...rest.map((f) => `${f.triage.review ? 'review' : f.triage.baseline ?? 'not failing'}: ${line(f)}`),
        ...c.fs.flatMap((f) => f.artifacts.map((a) => `[[ATTACHMENT|${a}]]`))].join('\n'))}</system-out>`] : []),
    ];
    const name = `${c.page}${c.viewport ? ` @${c.viewport}` : ''}`;
    (suites.get(c.locale) ?? suites.set(c.locale, []).get(c.locale)!).push(body.length
      ? `    <testcase classname="${xml(c.detector)}" name="${xml(name)}">\n${body.join('\n')}\n    </testcase>` : `    <testcase classname="${xml(c.detector)}" name="${xml(name)}"/>`);
  }
  const errors = r.scan.errors;
  const time = Math.max(0, (Date.parse(r.scan.endedAt) - Date.parse(r.scan.startedAt)) / 1000);
  return ['<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites name="l10n-scan" tests="${tests + (errors.length ? 1 : 0)}" failures="${failures}" errors="${errors.length ? 1 : 0}" time="${time}">`,
    ...[...suites].map(([locale, cs]) => `  <testsuite name="${xml(`locale ${locale}`)}" tests="${cs.length}" failures="${cs.filter((x) => x.includes('<failure')).length}" errors="0">\n${cs.join('\n')}\n  </testsuite>`),
    ...(errors.length ? [`  <testsuite name="scan" tests="1" failures="0" errors="1">\n    <testcase classname="l10n-scan" name="scan completed">\n      <error message="${xml(`${errors.length} error(s): the scan is incomplete`)}">${xml(errors.join('\n'))}</error>\n    </testcase>\n  </testsuite>`] : []),
    '</testsuites>', ''].join('\n');
}

// ---- SARIF 2.1.0 ----
const LEVEL: Record<Severity, Result.level> = { critical: 'error', major: 'error', minor: 'warning', info: 'note' };
const STATE = { new: 'new', existing: 'unchanged', changed: 'updated' } as const;

/**
 * Every finding. Resource findings point at their repository file and line. Page findings have no repository file, so their
 * physicalLocation is the absolute page URL (GitHub code scanning displays only results with a physicalLocation; it ignores
 * logicalLocations); the element selector and viewport are in the properties. Review candidates are "note", the lowest level.
 */
export function toSarif(r: ScanReport): Log {
  const anchored = (f: ReportedFinding) => !!f.sourceRefs[0] && !/^[a-z][a-z0-9+.-]*:\/\//i.test(f.sourceRefs[0]);
  const ids = [...new Set(r.findings.map((f) => f.detector.split('@')[0]))].sort();
  const rules: ReportingDescriptor[] = ids.map((id) => ({
    id, name: DETECTORS[id]?.title ?? id, shortDescription: { text: DETECTORS[id]?.title ?? id },
    fullDescription: { text: DETECTORS[id]?.description ?? id }, help: { text: DETECTORS[id]?.fix ?? 'See the finding description.' },
  }));
  const results: Result[] = r.findings.map((f) => {
    const m = anchored(f) ? /^(.*?):(\d+)$/.exec(f.sourceRefs[0].replaceAll('\\', '/')) : null;
    const physicalLocation = anchored(f)
      ? { artifactLocation: { uri: encodeURI(m ? m[1] : f.sourceRefs[0].replaceAll('\\', '/')) }, ...(m && { region: { startLine: Math.max(1, Number(m[2])) } }) }
      : { artifactLocation: { uri: f.page } };
    return {
      ruleId: f.detector.split('@')[0], ruleIndex: ids.indexOf(f.detector.split('@')[0]), level: f.triage.review ? 'note' : LEVEL[f.severity],
      message: { text: `${f.description} Expected: ${f.expected}. Actual: ${f.actual}.` },
      locations: [{ physicalLocation }],
      partialFingerprints: { 'l10nFingerprint/v1': f.fingerprint },
      ...(f.triage.baseline && { baselineState: STATE[f.triage.baseline] }),
      properties: { findingId: f.id, severity: f.severity, confidence: f.confidence, locale: f.locale, subcategory: f.subcategory, ...(f.element && { element: f.element }),
        ...(f.viewport && { viewport: f.viewport }), review: f.triage.review, newFailure: f.triage.newFailure },
    };
  });
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json', version: '2.1.0',
    runs: [{
      tool: { driver: { name: TOOL.name, version: TOOL.version, rules } },
      invocations: [{ executionSuccessful: r.verdict.exitCode !== 2, exitCode: r.verdict.exitCode, startTimeUtc: r.scan.startedAt, endTimeUtc: r.scan.endedAt,
        ...(r.scan.errors.length && { toolExecutionNotifications: r.scan.errors.map((e) => ({ level: 'error' as const, message: { text: e } })) }) }],
      results,
      properties: { target: r.scan.target },
    }],
  };
}

// ---- HTML (T26) ----
// One static file: no script, no external asset; a CSP meta blocks anything injected anyway. Every untrusted string goes through
// xml() (escapes & < > " ' and drops characters XML cannot carry), in text and in attributes alike.
const CSS = `:root{color-scheme:light dark;--fg:#1b1b1b;--bg:#fff;--muted:#4a4a4a;--line:#c8c8c8;--alt:#f3f3f3;--fail:#a1120f;--ok:#0f5c26}
@media (prefers-color-scheme:dark){:root{--fg:#ececec;--bg:#141414;--muted:#bdbdbd;--line:#4a4a4a;--alt:#1f1f1f;--fail:#ff9e9a;--ok:#86e0a4}}
*{box-sizing:border-box}body{margin:0 auto;max-width:72rem;padding:1rem;font:16px/1.5 system-ui,sans-serif;color:var(--fg);background:var(--bg);overflow-wrap:anywhere}
a{color:inherit}h1{font-size:1.6rem}.fail{color:var(--fail)}.pass{color:var(--ok)}.muted{color:var(--muted)}
table{border-collapse:collapse;width:100%;margin:.5rem 0 1.5rem}th,td{border:1px solid var(--line);padding:.35rem .5rem;text-align:start;vertical-align:top}
th{background:var(--alt)}caption{text-align:start;font-weight:600;padding:.25rem 0}
article{border:1px solid var(--line);border-inline-start:4px solid var(--fail);padding:0 1rem;margin:1rem 0}
dl{display:grid;grid-template-columns:max-content 1fr;gap:.25rem 1rem}dt{font-weight:600}dd{margin:0}code{font:.9em ui-monospace,monospace}
@media (max-width:40rem){dl{grid-template-columns:1fr}dd{margin-bottom:.4rem}
table.stack thead{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}table.stack tr{display:block;border:1px solid var(--line);margin-bottom:.75rem}
table.stack td{display:grid;grid-template-columns:7.5rem 1fr;gap:.5rem;border:0;border-bottom:1px solid var(--line)}table.stack td::before{content:attr(data-label);font-weight:600}}`;
/** A link only for http(s) URLs; anything else (javascript:, data:, relative junk) stays text. */
const link = (u?: string) => u && /^https?:\/\//i.test(u) ? `<a href="${xml(u)}">${xml(u)}</a>` : xml(u);
/** A stacked-on-phones table: `cells` are already-escaped HTML. */
function htmlTable(caption: string, head: string[], rows: string[][], trAttrs: string[] = []): string {
  if (!rows.length) return `<p>${xml(caption)}: none.</p>`;
  return `<table class="stack"><caption>${xml(caption)}</caption><thead><tr>${head.map((h) => `<th scope="col">${h}</th>`).join('')}</tr></thead><tbody>\n`
    + rows.map((r, i) => `<tr${trAttrs[i] ?? ''}>${r.map((c, k) => `<td data-label="${head[k]}">${c}</td>`).join('')}</tr>`).join('\n') + '\n</tbody></table>';
}
/** The engine filter's hook: page findings of an engine-aware report carry their engine. */
const engAttr = (f: Finding, eng: unknown) => (eng && engineOf(f) ? ` data-engine="${engineOf(f)}"` : '');
const findingRows = (fs: ReportedFinding[], withBaseline: boolean, eng?: unknown) => ({
  head: ['Severity', 'Confidence', ...(withBaseline ? ['Baseline'] : []), 'Detector', 'Locale', ...(eng ? ['Engine'] : []), 'Page', 'Element', 'Description'],
  attrs: fs.map((f) => engAttr(f, eng)),
  rows: fs.map((f) => [xml(f.severity), String(f.confidence), ...(withBaseline ? [xml(f.triage.baseline ?? '')] : []), `<code>${xml(f.detector)}</code>`, xml(f.locale),
    ...(eng ? [engineOf(f)] : []), link(f.page) + (f.viewport ? ` at ${xml(f.viewport)}` : ''), f.element ? `<code>${xml(f.element)}</code>` : '', xml(f.description)]),
});

export function toHtml(r: ScanReport): string {
  const v = r.verdict, c = v.counts, b = r.baseline, eng = engines(r);
  // CSS-only engine filter (the report stays script-free): a checked radio hides the page findings of every other engine.
  const filterCss = eng ? `\nfieldset.engines{border:1px solid var(--line);display:flex;flex-wrap:wrap;gap:0 1.25rem;padding:.25rem 1rem;margin:1rem 0}
fieldset.engines legend{font-weight:600}fieldset.engines label{display:inline-flex;align-items:center;gap:.5rem;min-height:44px}
fieldset.engines input{width:1.25rem;height:1.25rem;margin:0}`
    + eng.rows.map(({ engine: e }) => `\nbody:has(#engine-${e}:checked) [data-engine]:not([data-engine="${e}"]){display:none}`).join('') : '';
  const title = { pass: 'PASS', fail: 'FAIL', error: 'ERROR (scan incomplete)', 'baseline-updated': 'BASELINE UPDATED' }[v.result];
  const why = v.exitCode === 2 ? `${r.scan.errors.length} execution or configuration error(s); findings below are incomplete.`
    : v.result === 'baseline-updated' ? 'The baseline was rewritten from this scan; nothing fails.'
    : c.newFailures ? `${c.newFailures} new build-failing finding(s).` : 'No new build-failing findings.';
  const failing = r.findings.filter((f) => f.triage.newFailure);
  const other = r.findings.filter((f) => !f.triage.newFailure && !f.triage.review);
  const review = r.findings.filter((f) => !f.triage.newFailure && f.triage.review);
  const row = (k: string, val: string) => `<dt>${k}</dt><dd>${val}</dd>`;
  const out = ['<!DOCTYPE html>', '<html lang="en">', '<head>', '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">`,
    '<meta name="viewport" content="width=device-width, initial-scale=1">', `<title>Localization scan: ${title}</title>`, `<style>${CSS}${filterCss}</style>`, '</head>', '<body>', '<main>',
    `<h1>Localization scan: <span class="${v.result === 'fail' || v.result === 'error' ? 'fail' : 'pass'}">${title}</span></h1>`,
    `<p><strong>Exit code ${v.exitCode}.</strong> ${why}</p>`,
    `<dl>${row('Target', link(r.scan.target))}${row('Run', `${xml(r.scan.startedAt)} to ${xml(r.scan.endedAt)}`)}`
      + row('Policy', `fails on ${xml(v.policy.failOn)} or worse at confidence ${v.policy.minConfidence} or more; review candidates (confidence below ${v.policy.reviewBelowConfidence}) never fail`)
      + `${row('Baseline', b ? `${xml(b.path)}${b.updated ? ' (updated by this run)' : ''}` : 'none (every finding counts as new)')}</dl>`,
    htmlTable('Counts', ['Findings', 'Critical', 'Major', 'Minor', 'Info', 'Review', 'New failures'],
      [[c.findings, c.bySeverity.critical, c.bySeverity.major, c.bySeverity.minor, c.bySeverity.info, c.review, c.newFailures].map(String)]),
  ];
  if (b) out.push(`<p>Against the baseline: ${b.new} new, ${b.existing} existing, ${b.changed.length} changed, ${b.fixed.length} fixed, ${b.notRechecked.length} not re-checked.</p>`);
  if (eng) out.push('<h2>Engines</h2>', htmlTable('Coverage per engine', ENGINE_HEAD, eng.rows.map((e) => Object.values(e).map((x) => xml(x)))),
    ...(eng.risks.length ? [`<p><strong>Accepted risks:</strong> ${eng.risks.map((x) => `<code>${xml(x)}</code>`).join(', ')} (accepted by the user; see SECURITY_REVIEW.md).</p>`] : []),
    `<fieldset class="engines"><legend>Show findings measured in</legend>`
      + ['all', ...eng.rows.map((e) => e.engine)].map((e) => `<label><input type="radio" name="engine" id="engine-${e}"${e === 'all' ? ' checked' : ''}> ${e === 'all' ? 'All engines' : e}</label>`).join('')
      + '</fieldset>');
  if (r.scan.errors.length) out.push('<h2 class="fail">Errors</h2>', `<ul>${r.scan.errors.map((e) => `<li>${xml(e)}</li>`).join('')}</ul>`);
  out.push('<h2>New build-failing findings</h2>');
  if (!failing.length) out.push('<p>None.</p>');
  failing.forEach((f, n) => {
    const info = detectorInfo(f.detector);
    out.push(`<article${engAttr(f, eng)}>`, `<h3>${n + 1}. ${xml(f.severity)}: ${xml(info?.title ?? f.detector)} (${xml(f.subcategory)}), ${xml(f.locale)}</h3>`, '<dl>'
      + row('Page', link(f.page) + (f.viewport ? ` at ${xml(f.viewport)}` : '')) + (eng && engineOf(f) ? row('Engine', engineOf(f)) : '') + (f.element ? row('Element', `<code>${xml(f.element)}</code>`) : '')
      + row('Description', xml(f.description)) + row('Expected', xml(f.expected)) + row('Actual', xml(f.actual))
      + row('Details', `confidence ${f.confidence}, detector <code>${xml(f.detector)}</code>, ${xml(f.triage.baseline ?? 'no baseline')}, fingerprint <code>${xml(f.fingerprint)}</code>`)
      + (f.sourceRefs.length ? row('Source', f.sourceRefs.map((s) => `<code>${xml(s)}</code>`).join(', ')) : '')
      + (f.reproduction.length ? row('Reproduction', `<ol>${f.reproduction.map((s) => `<li>${xml(s)}</li>`).join('')}</ol>`) : '')
      // Artifacts are report-relative paths the engine wrote; a scheme (javascript:, data:) is never linked.
      + f.artifacts.map((a) => row('Screenshot', /^[a-z][a-z0-9+.-]*:/i.test(a) ? xml(a) : `<a href="${xml(encodeURI(a))}">${xml(a)}</a>`)).join('')
      + (info ? row('Fix', xml(info.fix)) : '') + '</dl>', '</article>');
  });
  const o = findingRows(other, !!b, eng), rv = findingRows(review, !!b, eng);
  out.push('<h2>Other findings (not failing this build)</h2>', htmlTable('Other findings', o.head, o.rows, o.attrs),
    '<h2>Review candidates (never fail the build)</h2>', htmlTable('Review candidates', rv.head, rv.rows, rv.attrs));
  if (b?.fixed.length) out.push('<h2>Fixed since the baseline</h2>', htmlTable('Fixed', ['Detector', 'Locale', 'Page', 'Element'],
    b.fixed.map((e) => [`<code>${xml(e.detector)}</code>`, xml(e.locale), link(e.page), e.element ? `<code>${xml(e.element)}</code>` : ''])));
  out.push(`<p class="muted">Generated by ${TOOL.name} ${TOOL.version} from report.json.</p>`, '</main>', '</body>', '</html>', '');
  return out.join('\n');
}
