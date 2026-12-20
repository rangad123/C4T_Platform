import { createHash, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';

export type Severity = 'critical' | 'major' | 'minor' | 'info';
export type Category =
  | 'translation' | 'linguistic' | 'resource' | 'layout' | 'visual' | 'rtl'
  | 'i18n-format' | 'encoding' | 'functional' | 'pseudo-localization' | 'language';
/** How the finding was produced. Pseudo-localization results stay separate from real translation QA. */
export type Method = 'deterministic' | 'ai' | 'pseudo';
export type Status =
  | 'detected' | 'verification-pending' | 'reproduced' | 'confirmed'
  | 'false-positive' | 'unconfirmed' | 'duplicate' | 'fixed' | 'recurring';

export interface Evidence {
  kind: 'measurement' | 'dom' | 'text' | 'file' | 'screenshot' | 'ai-quote' | 'http';
  summary: string;
  data?: unknown;
}

export interface Verification {
  at: string;
  by: string; // detector id or 'human:<name>'
  method: Method | 'manual';
  result: 'reproduced' | 'not-reproduced' | 'confirmed' | 'rejected';
  evidence: Evidence[];
}

export interface Finding {
  id: string;
  fingerprint: string;
  application: string;
  category: Category;
  subcategory: string;
  method: Method;
  detector: string; // e.g. "checks/overflow@1"
  locale: string;
  page?: string; // URL or resource file path
  element?: string; // CSS selector or translation key
  severity: Severity;
  confidence: number; // 0..1
  description: string;
  expected: string;
  actual: string;
  evidence: Evidence[];
  artifacts: string[]; // artifact store references (screenshots etc.)
  reproduction: string[];
  sourceRefs: string[]; // e.g. "locales/de.json:12"
  firstDetected: string;
  lastDetected: string;
  status: Status;
  verifications: Verification[];
  /**
   * Root-cause group id. Set only when the producing check explicitly asserts a shared cause (`NewFinding.groupKey`);
   * unset = the finding is its own group. Never part of the fingerprint, never replaces the finding.
   */
  group?: string;
  /** Viewport the finding was measured at (e.g. "375x800"); unset = the runner's default viewport. Hashed into the fingerprint only when set. */
  viewport?: string;
}

export type NewFinding = Omit<Finding, 'id' | 'fingerprint' | 'group' | 'firstDetected' | 'lastDetected' | 'status' | 'verifications' | 'artifacts' | 'reproduction' | 'sourceRefs' | 'evidence'> &
  Partial<Pick<Finding, 'artifacts' | 'reproduction' | 'sourceRefs' | 'evidence'>> & {
    /** Extra stable discriminator when category/subcategory/element is not unique (e.g. placeholder name). */
    fingerprintKey?: string;
    /**
     * The producer's assertion that findings with the same key share one underlying cause (e.g. one message missing
     * several plural forms). Scoped by application, category, subcategory and detector; omit when no shared cause is shown.
     */
    groupKey?: string;
  };

/** Drops fragment and sorts query so the same page fingerprints the same. */
export function normalizePage(page: string | undefined): string {
  if (!page) return '';
  try {
    const u = new URL(page);
    u.hash = '';
    u.searchParams.sort();
    return u.toString();
  } catch {
    return page.replaceAll('\\', '/');
  }
}

const sha = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);

// Phase 4 T08 (decision D2a): the scan's `canonicalOrigin` and (T08 rest) its `volatileQueryParams`. Unset (the default) =
// byte-identical fingerprints. The setters change the process-wide default; runScan uses withPageIdentity instead, so scans running
// at once in one process each keep their own (prompt 76).
interface PageIdentity { origin?: { from: string; to: string }; volatile: ReadonlySet<string> }
let defaultIdentity: PageIdentity = { volatile: new Set() };
const scopedIdentity = new AsyncLocalStorage<PageIdentity>();
const identity = () => scopedIdentity.getStore() ?? defaultIdentity;
const originOf = (from?: string, to?: string) => (from && to ? { from: new URL(from).origin, to: new URL(to).origin } : undefined);

/** Hash pages on origin `from` as if they were on `to` (e.g. a dev server port → the production origin). No arguments = off. */
export function setCanonicalOrigin(from?: string, to?: string): void {
  defaultIdentity = { ...defaultIdentity, origin: originOf(from, to) };
}

/** Query parameter names (exact, as decoded) whose values do not change what a static check measures, e.g. a search term. No argument = off. */
export function setVolatileQueryParams(names: readonly string[] = []): void {
  defaultIdentity = { ...defaultIdentity, volatile: new Set(names) };
}

/** Runs `fn` (and everything it awaits) with its own canonical origin and volatile query parameters, instead of the process-wide ones. */
export function withPageIdentity<T>(o: { from?: string; to?: string; volatileQueryParams?: readonly string[] }, fn: () => T): T {
  return scopedIdentity.run({ origin: originOf(o.from, o.to), volatile: new Set(o.volatileQueryParams ?? []) }, fn);
}

/**
 * `page` with the canonical origin when it is on the scanned origin and, for a `checks/*` detector, without the volatile
 * query parameters (every occurrence). Anything else unchanged.
 */
export function canonicalPage(page: string | undefined, detector?: string): string | undefined {
  const { origin: pageIdentity, volatile: volatileParams } = identity();
  const dropQuery = volatileParams.size > 0 && !!detector?.startsWith('checks/');
  if ((!pageIdentity && !dropQuery) || !page) return page;
  try {
    const u = new URL(page);
    if (dropQuery && [...u.searchParams.keys()].some((k) => volatileParams.has(k))) {
      for (const k of volatileParams) u.searchParams.delete(k);
      page = u.href;
    }
    return pageIdentity && u.origin === pageIdentity.from ? new URL(u.pathname + u.search + u.hash, pageIdentity.to).href : page;
  } catch {
    return page;
  }
}

/** Stable across runs: excludes timestamps, measurements and wording. */
export function fingerprint(f: Pick<NewFinding, 'application' | 'category' | 'subcategory' | 'detector' | 'locale' | 'page' | 'element' | 'fingerprintKey' | 'viewport'>): string {
  const detector = f.detector.split('@')[0]; // detector version bumps must not reset history
  const base = sha([f.application, f.category, f.subcategory, detector, f.locale, normalizePage(canonicalPage(f.page, f.detector)), f.element ?? '', f.fingerprintKey ?? '']);
  return f.viewport ? viewportFingerprint(base, f.viewport) : base;
}

/** The fingerprint a finding gets at `viewport`, derived from its default-viewport fingerprint (fingerprintKey is not stored, so callers can only compare these). */
export const viewportFingerprint = (base: string, viewport: string): string => sha(['viewport', base, viewport]);

function groupId(f: Pick<NewFinding, 'application' | 'category' | 'subcategory' | 'detector'>, key: string): string {
  const parts = ['group', f.application, f.category, f.subcategory, f.detector.split('@')[0], key];
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
}

export interface FindingGroup {
  group: string;
  /** Most severe member (ties: lowest fingerprint). A view only: every member stays a full finding. */
  primary: Finding;
  findings: Finding[];
  locales: string[];
  pages: string[];
}

const RANK: Record<Severity, number> = { critical: 0, major: 1, minor: 2, info: 3 };

/** Pure view over findings: ungrouped findings form their own group (by fingerprint). Order-independent. */
export function groupFindings(fs: readonly Finding[]): FindingGroup[] {
  const by = new Map<string, Finding[]>();
  for (const f of fs) {
    const k = f.group ?? f.fingerprint;
    by.set(k, [...(by.get(k) ?? []), f]);
  }
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return [...by].sort(([a], [b]) => cmp(a, b)).map(([group, members]) => {
    const findings = [...members].sort((a, b) => cmp(a.fingerprint, b.fingerprint));
    const primary = [...findings].sort((a, b) => RANK[a.severity] - RANK[b.severity])[0];
    const uniq = (xs: (string | undefined)[]) => [...new Set(xs.filter((x): x is string => !!x))].sort();
    return { group, primary, findings, locales: uniq(findings.map((f) => f.locale)), pages: uniq(findings.map((f) => f.page)) };
  });
}

export function createFinding(input: NewFinding, now = new Date().toISOString()): Finding {
  if (!(input.confidence >= 0 && input.confidence <= 1)) throw new RangeError(`confidence must be 0..1, got ${input.confidence}`);
  if (input.method === 'ai' && !(input.evidence?.length)) throw new Error('AI findings require evidence');
  const { fingerprintKey: _k, groupKey, ...rest } = input;
  return {
    evidence: [], artifacts: [], reproduction: [], sourceRefs: [],
    ...rest,
    ...(groupKey !== undefined && { group: groupId(input, groupKey) }),
    id: randomUUID(),
    fingerprint: fingerprint(input),
    firstDetected: now,
    lastDetected: now,
    status: 'detected',
    verifications: [],
  };
}
