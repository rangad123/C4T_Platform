/**
 * Deterministic report-to-report correlation (BT4). Pure: no database, no AI.
 *
 * Only technical facts count: error signature, endpoints, URLs, stack frames,
 * the reproduction steps, components and relationships people already made.
 * Titles and descriptions are never read here, so two reports can never be
 * matched on similar wording alone.
 */

export type MatchKind = 'EXACT_DUPLICATE' | 'LIKELY_DUPLICATE' | 'RELATED' | 'INDEPENDENT'
export type MatchSignalName =
  | 'errorSignature'
  | 'endpoint'
  | 'stack'
  | 'url'
  | 'steps'
  | 'component'
  | 'relationship'
  | 'testCase'
  | 'semantic'
export interface MatchSignal {
  signal: MatchSignalName
  detail: string
}
export interface Verdict {
  candidateBugId: string
  kind: MatchKind
  method: 'SYSTEM' | 'AI' | 'HUMAN'
  confidence: number
  signals: MatchSignal[]
  explanation: string
}

/** The part of a normalised report profile the matcher reads. */
export interface MatchFacts {
  bugId: string
  errorSignature: string | null
  urls: string[]
  endpoints: string[]
  stackFrames: string[]
  components: string[]
  /** Normalised steps (stepsFingerprint here, ReportFacts.stepsKey from BT2); null when unusable. */
  stepsKey: string | null
  /** Bug.duplicateOfId: a person already marked this report a duplicate. */
  duplicateOfId: string | null
  testCaseId: string | null
}

const MIN_STEPS_CHARS = 15
/** An error signature that is only an HTTP status, as extract.ts writes it. */
export const BARE_STATUS = /^http [45]\d\d\b/i
/** Only an error's class name, no message ("java.lang.nullpointerexception"). A code such as "err_ssl_protocol_error" says more. */
const BARE_NAME = /^(?!err_)[\w$.#]*(?:error|exception):?$/i

/**
 * The reproduction pattern with wording noise removed: numbering, bullets,
 * quoted values, numbers, punctuation and case. Two reports that follow the
 * same steps with different data get the same fingerprint.
 */
export function stepsFingerprint(text: string | null | undefined): string | null {
  if (!text) return null
  const steps = text
    .split(/\r?\n|;|->|→|\s(?=\d+[.)]\s)/)
    .map((s) =>
      s
        .toLowerCase()
        .replace(/^\s*(?:step\s*)?(?:\d+|[a-z])[.):]\s+/, '')
        .replace(/^\s*[-*•]+\s*/, '')
        .replace(/(["'`“”‘’]).*?\1|“.*?”|‘.*?’/g, ' ')
        .replace(/\d+/g, ' ')
        .replace(/[^\p{L}\s]+/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim(),
    )
    .filter((s) => s.length > 0)
  const joined = steps.join(' > ')
  return joined.length >= MIN_STEPS_CHARS ? joined : null
}

const norm = (s: string) => s.trim().toLowerCase().replace(/\/+$/, '')
function shared(a: string[], b: string[]): string[] {
  const set = new Set(b.map(norm))
  const seen = new Set<string>()
  return a.filter((x) => {
    const n = norm(x)
    if (!n || !set.has(n) || seen.has(n)) return false
    seen.add(n)
    return true
  })
}
/** Same top of the stack: the first min(3, both lengths) frames are identical. */
function sameStackTop(a: string[], b: string[]): boolean {
  const n = Math.min(3, a.length, b.length)
  if (n === 0) return false
  for (let i = 0; i < n; i++) if (norm(a[i]!) !== norm(b[i]!)) return false
  return true
}
const q = (s: string) => `“${s.length > 120 ? s.slice(0, 117) + '...' : s}”`
const list = (xs: string[]) =>
  xs.slice(0, 3).join(', ') + (xs.length > 3 ? ` and ${xs.length - 3} more` : '')

const LABEL: Record<MatchKind, string> = {
  EXACT_DUPLICATE: 'Exact duplicate',
  LIKELY_DUPLICATE: 'Likely duplicate',
  RELATED: 'Related',
  INDEPENDENT: 'Independent',
}

/**
 * Compare report `a` (the one being placed) with candidate `b`.
 * Returns null when nothing technical connects them (independent).
 *
 * EXACT_DUPLICATE needs the same error signature (more than a bare HTTP status) AND one of: a shared
 * endpoint, the same top of the stack, or a shared URL with the same steps.
 * Two different error signatures never make a duplicate, only "related".
 */
export function scoreDeterministic(a: MatchFacts, b: MatchFacts): Verdict | null {
  if (a.bugId === b.bugId) return null
  const signals: MatchSignal[] = []
  const phrases: string[] = []

  // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing -- a blank signature counts as none
  const sigA = a.errorSignature?.trim() || null
  // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing -- a blank signature counts as none
  const sigB = b.errorSignature?.trim() || null
  const sigEq = !!sigA && !!sigB && norm(sigA) === norm(sigB)
  const sigConflict = !!sigA && !!sigB && !sigEq
  if (sigEq) {
    signals.push({ signal: 'errorSignature', detail: sigA })
    phrases.push(`the same error ${q(sigA)}`)
  }

  const endpoints = shared(a.endpoints, b.endpoints)
  if (endpoints.length) {
    signals.push({ signal: 'endpoint', detail: endpoints.join(', ') })
    phrases.push(`the same endpoint ${list(endpoints)}`)
  }
  const stackEq = sameStackTop(a.stackFrames, b.stackFrames)
  const stackShared = shared(a.stackFrames, b.stackFrames)
  if (stackEq) {
    signals.push({ signal: 'stack', detail: a.stackFrames.slice(0, 3).join(' < ') })
    phrases.push(`the same top of the stack trace (${a.stackFrames[0]})`)
  } else if (stackShared.length) {
    signals.push({ signal: 'stack', detail: `shared frame ${stackShared[0]}` })
    phrases.push(`a shared stack frame (${stackShared[0]})`)
  }
  const urls = shared(a.urls, b.urls)
  if (urls.length) {
    signals.push({ signal: 'url', detail: urls.join(', ') })
    phrases.push(`the same page ${list(urls)}`)
  }
  const stepsEq = !!a.stepsKey && a.stepsKey === b.stepsKey
  if (stepsEq) {
    signals.push({ signal: 'steps', detail: a.stepsKey! })
    phrases.push('the same reproduction steps')
  }
  const components = shared(a.components, b.components)
  if (components.length) {
    signals.push({ signal: 'component', detail: components.join(', ') })
    phrases.push(`the same component ${list(components)}`)
  }
  const markedDuplicate =
    a.duplicateOfId === b.bugId ||
    b.duplicateOfId === a.bugId ||
    (!!a.duplicateOfId && a.duplicateOfId === b.duplicateOfId)
  if (markedDuplicate) {
    signals.push({ signal: 'relationship', detail: 'marked duplicate on the bug' })
    phrases.push('a person already marked one a duplicate of the other')
  }
  const sameTestCase = !!a.testCaseId && a.testCaseId === b.testCaseId
  if (sameTestCase) {
    signals.push({ signal: 'testCase', detail: a.testCaseId! })
    phrases.push('the same test case')
  }

  if (signals.every((s) => s.signal === 'component')) return null

  // Each extra corroborating signal adds a little, inside the kind's band.
  const extra = (used: number) => Math.max(0, signals.length - used) * 2
  let kind: MatchKind
  let confidence: number
  // A bare HTTP status ("http 500") is shared by many causes: alone it only makes the pair related; on the same endpoint or page, likely.
  const sigNamesCause = sigEq && !BARE_STATUS.test(sigA)
  // An error's name without its message is as common: with nothing else in common (a component does not count) the pair is only related.
  const sigAlone = signals.every((s) => s.signal === 'errorSignature' || s.signal === 'component')
  if (sigNamesCause && (endpoints.length > 0 || stackEq || (urls.length > 0 && stepsEq))) {
    kind = 'EXACT_DUPLICATE'
    confidence = Math.min(99, 95 + extra(2))
  } else if (!sigConflict && markedDuplicate) {
    kind = 'LIKELY_DUPLICATE'
    confidence = Math.min(92, 88 + extra(1))
  } else if (!sigConflict && (stackEq || (stepsEq && (urls.length > 0 || endpoints.length > 0)))) {
    kind = 'LIKELY_DUPLICATE'
    confidence = Math.min(90, 80 + extra(2))
  } else if (
    (sigNamesCause && !(sigAlone && BARE_NAME.test(sigA))) ||
    (sigEq && (endpoints.length > 0 || urls.length > 0))
  ) {
    kind = 'LIKELY_DUPLICATE'
    confidence = Math.min(85, 72 + extra(1))
  } else {
    kind = 'RELATED'
    const strong = endpoints.length > 0 || stackShared.length > 0 || stepsEq || markedDuplicate
    confidence = Math.min(60, (strong ? 45 : 30) + extra(1))
  }

  let explanation = `${LABEL[kind]}: both reports show ${joinPhrases(phrases)}.`
  if (sigConflict) {
    explanation += ` The errors differ (${q(sigA)} vs ${q(sigB)}), so this is not treated as a duplicate.`
  }
  return { candidateBugId: b.bugId, kind, method: 'SYSTEM', confidence, signals, explanation }
}

function joinPhrases(p: string[]): string {
  if (p.length <= 1) return p.join('')
  return `${p.slice(0, -1).join(', ')} and ${p[p.length - 1]}`
}

const RANK: Record<MatchKind, number> = {
  EXACT_DUPLICATE: 3,
  LIKELY_DUPLICATE: 2,
  RELATED: 1,
  INDEPENDENT: 0,
}
/** Strongest first: kind, then confidence. */
export function compareVerdicts(x: Verdict, y: Verdict): number {
  return RANK[y.kind] - RANK[x.kind] || y.confidence - x.confidence
}
export const kindRank = (k: MatchKind) => RANK[k]
