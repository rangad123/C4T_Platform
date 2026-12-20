// Phase 4 T07 + T10: review tier, build verdict, exit codes and the committed baseline. Pure functions; reporters only render.
import { scopeKey, type Finding, type Severity } from '@l10n/core';

export interface Policy { failOn: Severity; minConfidence: number }
/** Decision D3 (review candidates): weak-heuristic findings (confidence below this) are reported but never fail a build. */
export const REVIEW_CONFIDENCE = 0.5;
const RANK: Record<Severity, number> = { critical: 0, major: 1, minor: 2, info: 3 };

export type BaselineStatus = 'new' | 'existing' | 'changed';
export interface Triage {
  /** A review candidate: visible in every report, never fails the build. */
  review: boolean;
  /** Meets the policy on its own (severity and confidence), whatever the baseline says. */
  failing: boolean;
  /** Against the baseline; unset when the scan ran without one. */
  baseline?: BaselineStatus;
  /** Fails this build: `failing`, and not already failing in the baseline. */
  newFailure: boolean;
}

/** The identity and the policy-relevant fields of a finding, as committed in the baseline file. */
export interface BaselineEntry {
  fingerprint: string; detector: string; category: string; subcategory: string; locale: string;
  page?: string; element?: string; viewport?: string; severity: Severity; confidence: number;
}
export interface Baseline { schemaVersion: 1; tool: 'l10n-scan'; createdAt: string; target: string; canonicalOrigin?: string; volatileQueryParams?: string[]; findings: BaselineEntry[] }

export const isReview = (f: Pick<Finding, 'confidence'>) => f.confidence < REVIEW_CONFIDENCE;
export const isFailing = (f: Pick<Finding, 'severity' | 'confidence'>, p: Policy) =>
  !isReview(f) && f.confidence >= p.minConfidence && RANK[f.severity] <= RANK[p.failOn];

export interface Comparison {
  triage: Map<string, Triage>; // by fingerprint
  changed: { fingerprint: string; from: Pick<BaselineEntry, 'severity' | 'confidence'>; to: Pick<BaselineEntry, 'severity' | 'confidence'> }[];
  /** In the baseline, absent now, and its scope (detector, locale, page[, viewport]) was re-checked in this scan. */
  fixed: BaselineEntry[];
  /** In the baseline, absent now, but this scan did not re-check its scope: still open, never counted as fixed. */
  notRechecked: BaselineEntry[];
}

/** Triage every finding by fingerprint (the existing identity; with canonicalOrigin when the scan set one). */
export function compare(findings: readonly Finding[], policy: Policy, baseline?: Baseline, checkedScopes: ReadonlySet<string> = new Set()): Comparison {
  const prior = new Map(baseline?.findings.map((e) => [e.fingerprint, e]));
  const triage = new Map<string, Triage>();
  const changed: Comparison['changed'] = [];
  for (const f of findings) {
    const was = prior.get(f.fingerprint);
    const failing = isFailing(f, policy);
    const status: BaselineStatus | undefined = !baseline ? undefined : !was ? 'new'
      : was.severity !== f.severity || was.confidence !== f.confidence ? 'changed' : 'existing';
    if (status === 'changed') changed.push({ fingerprint: f.fingerprint, from: { severity: was!.severity, confidence: was!.confidence }, to: { severity: f.severity, confidence: f.confidence } });
    // A finding already failing in the baseline is accepted debt; one that newly crosses the policy (new, or escalated) fails.
    triage.set(f.fingerprint, { review: isReview(f), failing, ...(status && { baseline: status }), newFailure: failing && !(was && isFailing(was, policy)) });
  }
  const now = new Set(findings.map((f) => f.fingerprint));
  const gone = baseline?.findings.filter((e) => !now.has(e.fingerprint)) ?? [];
  return { triage, changed, fixed: gone.filter((e) => checkedScopes.has(scopeKey(e))), notRechecked: gone.filter((e) => !checkedScopes.has(scopeKey(e))) };
}

/**
 * Exit codes. 2: the scan did not complete (config, scope, baseline or execution error), whatever was found.
 * 1: completed, with at least one new build-failing finding. 0: completed, none.
 */
export function exitCode(errors: readonly string[], triage: Iterable<Triage>): 0 | 1 | 2 {
  if (errors.length) return 2;
  for (const t of triage) if (t.newFailure) return 1;
  return 0;
}

/** The baseline to commit: one entry per fingerprint, sorted, pages as hashed (canonical origin applied by the caller). */
export function createBaseline(findings: readonly Finding[], meta: { target: string; canonicalOrigin?: string; volatileQueryParams?: string[]; createdAt?: string }, page: (p?: string, detector?: string) => string | undefined = (p) => p): Baseline {
  const seen = new Map<string, BaselineEntry>();
  for (const f of findings) if (!seen.has(f.fingerprint)) seen.set(f.fingerprint, {
    fingerprint: f.fingerprint, detector: f.detector.split('@')[0], category: f.category, subcategory: f.subcategory, locale: f.locale,
    ...(f.page && { page: page(f.page, f.detector) }), ...(f.element && { element: f.element }), ...(f.viewport && { viewport: f.viewport }),
    severity: f.severity, confidence: f.confidence,
  });
  return {
    schemaVersion: 1, tool: 'l10n-scan', createdAt: meta.createdAt ?? new Date().toISOString(), target: meta.target,
    ...(meta.canonicalOrigin && { canonicalOrigin: meta.canonicalOrigin }),
    ...(meta.volatileQueryParams?.length && { volatileQueryParams: meta.volatileQueryParams }),
    findings: [...seen.values()].sort((a, b) => (a.fingerprint < b.fingerprint ? -1 : 1)),
  };
}

const SEVERITIES = ['critical', 'major', 'minor', 'info'];
/** Parses a committed baseline file; throws with the reason on anything malformed. */
export function parseBaseline(text: string): Baseline {
  const b = JSON.parse(text);
  if (b?.schemaVersion !== 1 || b.tool !== 'l10n-scan' || !Array.isArray(b.findings)) throw new Error('not an l10n-scan baseline (schemaVersion 1)');
  for (const [i, e] of b.findings.entries()) {
    if (typeof e?.fingerprint !== 'string' || !/^[0-9a-f]{32}$/.test(e.fingerprint) || !SEVERITIES.includes(e.severity) || typeof e.confidence !== 'number'
      || typeof e.detector !== 'string' || typeof e.locale !== 'string') throw new Error(`findings[${i}] is malformed`);
  }
  return b;
}
