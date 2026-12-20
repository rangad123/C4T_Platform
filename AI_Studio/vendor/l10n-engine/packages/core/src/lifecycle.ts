import type { Finding, Status, Verification } from './finding.ts';

// Detected → Verification Pending → Reproduced → Confirmed, plus side exits.
const TRANSITIONS: Record<Status, Status[]> = {
  // 'fixed' from any open state: mergeRun closes a finding when its re-checked scope no longer reproduces it.
  'detected': ['verification-pending', 'duplicate', 'false-positive', 'fixed'],
  'verification-pending': ['reproduced', 'unconfirmed', 'duplicate', 'false-positive', 'fixed'],
  'reproduced': ['confirmed', 'false-positive', 'fixed'],
  'confirmed': ['fixed', 'false-positive'],
  'unconfirmed': ['verification-pending', 'false-positive', 'fixed'],
  'fixed': ['recurring'],
  'recurring': ['verification-pending', 'fixed', 'false-positive'],
  'false-positive': [],
  'duplicate': [],
};

const NEEDS_EVIDENCE: Status[] = ['reproduced', 'confirmed'];
const OPEN: Status[] = ['detected', 'verification-pending', 'reproduced', 'confirmed', 'unconfirmed', 'recurring'];

export function canTransition(from: Status, to: Status): boolean {
  return TRANSITIONS[from].includes(to);
}

/** Returns a new finding; throws on illegal transitions or unevidenced confirmation. */
export function transition(f: Finding, to: Status, verification?: Verification): Finding {
  if (!canTransition(f.status, to)) throw new Error(`illegal transition ${f.status} → ${to} for ${f.id}`);
  if (NEEDS_EVIDENCE.includes(to) && !verification?.evidence.length) throw new Error(`${to} requires a verification with evidence`);
  return { ...f, status: to, verifications: verification ? [...f.verifications, verification] : f.verifications };
}

/** Scope key: which (detector, locale, page[, viewport]) a run actually re-checked. The viewport is appended only when set. */
export const scopeKey = (f: Pick<Finding, 'detector' | 'locale' | 'page' | 'viewport'>): string =>
  `${f.detector.split('@')[0]}|${f.locale}|${f.page ?? ''}${f.viewport ? `|${f.viewport}` : ''}`;

export interface MergeResult {
  findings: Finding[];
  summary: { new: number; recurring: number; ongoing: number; fixed: number; notRechecked: number; duplicatesInRun: number };
}

/**
 * Merges this run's findings into the history by fingerprint.
 * A previous open finding becomes `fixed` only if this run re-checked its scope (`coverage`)
 * and did not reproduce it. Silence outside the covered scope never closes a finding.
 */
export function mergeRun(previous: Finding[], current: Finding[], coverage: Set<string>, now = new Date().toISOString()): MergeResult {
  const summary = { new: 0, recurring: 0, ongoing: 0, fixed: 0, notRechecked: 0, duplicatesInRun: 0 };
  const byFp = new Map(previous.map((f) => [f.fingerprint, f]));
  const seen = new Map<string, Finding>();

  for (const c of current) {
    const dup = seen.get(c.fingerprint);
    if (dup) {
      dup.evidence.push(...c.evidence);
      summary.duplicatesInRun++;
      continue;
    }
    const prev = byFp.get(c.fingerprint);
    let next: Finding;
    if (!prev) {
      next = { ...c, evidence: [...c.evidence] };
      summary.new++;
    } else {
      // The group follows the current run (grouping rules may change); history, status and identity stay prev's.
      const { group: _g, ...kept } = prev;
      const base = { ...kept, lastDetected: now, evidence: [...c.evidence], severity: c.severity, confidence: c.confidence, actual: c.actual, description: c.description, ...(c.group && { group: c.group }) };
      if (prev.status === 'fixed') {
        next = transition(base, 'recurring');
        summary.recurring++;
      } else {
        next = base;
        summary.ongoing++;
      }
    }
    seen.set(c.fingerprint, next);
  }

  const out = [...seen.values()];
  for (const p of previous) {
    if (seen.has(p.fingerprint)) continue;
    if (OPEN.includes(p.status) && coverage.has(scopeKey(p))) {
      out.push(transition(p, 'fixed')); // goes through the state machine; throws if OPEN and TRANSITIONS ever disagree
      summary.fixed++;
    } else {
      if (OPEN.includes(p.status)) summary.notRechecked++;
      out.push(p);
    }
  }
  return { findings: out, summary };
}
