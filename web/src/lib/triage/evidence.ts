import type { EvidenceRef, IssueDetail } from './types'

/** Ids the issue page can name, built from the issue read and the member bug reads. */
export interface EvidenceIndex {
  /** bugId → BUG-… reference. */
  bugs: Map<string, string>
  /** attachment row id → file name and the bug it belongs to. */
  attachments: Map<string, { name: string; bugId: string }>
  /** comment id → the bug it was written on. */
  comments: Map<string, { bugId: string }>
  /** issue id → TRI-… reference. */
  issues: Map<string, string>
}

/** The member bug read fields this module needs (a subset of GET /v1/bugs/:id). */
export interface EvidenceBugRead {
  id: string
  reference: string
  attachments: readonly { id: string; file: { originalName: string } }[]
  comments: readonly { id: string }[]
}

export function buildEvidenceIndex(
  detail: IssueDetail,
  bugs: readonly EvidenceBugRead[],
): EvidenceIndex {
  const index: EvidenceIndex = {
    bugs: new Map(),
    attachments: new Map(),
    comments: new Map(),
    issues: new Map([[detail.issue.id, detail.issue.reference]]),
  }
  for (const r of detail.reports) index.bugs.set(r.bugId, r.reference)
  for (const b of bugs) {
    index.bugs.set(b.id, b.reference)
    for (const a of b.attachments)
      index.attachments.set(a.id, { name: a.file.originalName, bugId: b.id })
    for (const c of b.comments) index.comments.set(c.id, { bugId: b.id })
  }
  for (const s of detail.impact.sharedCause) index.issues.set(s.other.id, s.other.reference)
  for (const p of detail.history.previouslyReported) index.issues.set(p.issueId, p.reference)
  return index
}

/** Report fields in plain words. An unknown field name is shown as sent. */
const FIELD_WORDS: Record<string, string> = {
  title: 'title',
  description: 'description',
  preCondition: 'precondition',
  stepsToReproduce: 'steps to reproduce',
  expectedResult: 'expected result',
  actualResult: 'actual result',
  severity: 'severity',
  reproducibility: 'reproducibility',
  videoUrl: 'video',
  featureName: 'feature',
  components: 'components',
  endpoints: 'endpoints',
  urls: 'pages',
  environment: 'environment',
  errorSignature: 'error',
  stackFrames: 'stack trace',
  recommendations: 'AI suggestions',
}

/** What a ref points at when its id is not one this page knows. */
const TYPE_WORDS: Record<string, string> = {
  bug: 'A report',
  attachment: 'An attachment',
  comment: 'A comment',
  testReport: 'A test report',
  profile: 'Report data',
  match: 'A duplicate match',
  issue: 'An issue',
  decision: 'A decision',
  testCase: 'A test case',
}

function fieldWords(field: string | undefined): string | null {
  if (!field) return null
  return FIELD_WORDS[field] ?? field
}

function quoted(quote: string | undefined): string {
  return quote ? `: “${quote}”` : ''
}

/**
 * A plain label for one evidence ref, for example `BUG-12, steps to reproduce: “Tap pay”`.
 * Never throws: an id the page cannot resolve falls back to the type in words.
 */
export function evidenceLabel(ref: EvidenceRef, index: EvidenceIndex): string {
  const field = fieldWords(ref.field)
  const q = quoted(ref.quote)
  switch (ref.type) {
    case 'bug': {
      const reference = index.bugs.get(ref.id)
      const head = reference ?? TYPE_WORDS.bug
      return `${head}${field ? `, ${field}` : ''}${q}`
    }
    case 'profile': {
      const reference = index.bugs.get(ref.id)
      const head = reference ? `${reference} report data` : TYPE_WORDS.profile
      return `${head}${field ? `, ${field}` : ''}${q}`
    }
    case 'attachment': {
      const a = index.attachments.get(ref.id)
      if (!a) return `${TYPE_WORDS.attachment}${q}`
      const on = index.bugs.get(a.bugId)
      return `Attachment ${a.name}${on ? ` on ${on}` : ''}${q}`
    }
    case 'comment': {
      const c = index.comments.get(ref.id)
      const on = c ? index.bugs.get(c.bugId) : undefined
      return `${on ? `Comment on ${on}` : TYPE_WORDS.comment}${q}`
    }
    case 'issue': {
      const reference = index.issues.get(ref.id)
      return `${reference ?? TYPE_WORDS.issue}${field ? `, ${field}` : ''}${q}`
    }
    default:
      return `${TYPE_WORDS[ref.type] ?? 'A record'}${q}`
  }
}
