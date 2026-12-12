/**
 * Correlation with the database (BT4): find candidates, place a new report
 * into an issue, record matches, and ask the model for proposals.
 *
 * Rules held here:
 * - same project only; deleted bugs never take part;
 * - only a deterministic EXACT_DUPLICATE attaches automatically (SYSTEM,
 *   recorded as a decision, undone by "separate");
 * - a pair is one TriageMatch row, oriented bugId = newer report;
 * - a REJECTED pair is never proposed or attached again; ACCEPTED/REJECTED
 *   rows are never rewritten by a re-run.
 */
import type { Prisma } from '@prisma/client'
import { prisma } from '../../../lib/prisma.js'
import { NotFoundError } from '../../../lib/errors.js'
import {
  attachReport,
  createIssueForReport,
  reopenAfterFix,
  withProjectLock,
} from '../triage.service.js'
import { isFixedSide, type AnalysisInput, type CompareOutput } from '../triage.types.js'
import {
  compareVerdicts,
  kindRank,
  scoreDeterministic,
  stepsFingerprint,
  type MatchFacts,
  type Verdict,
} from './score.js'
import { mergeAiOverRules } from './ai-merge.js'
import { buildAnalysisInput } from '../ingest/index.js'
import { MAX_INPUT_CHARS } from '../ai/client.js'

type Db = Prisma.TransactionClient | typeof prisma

/** How many recent reports a deterministic scan reads at most. */
const SCAN_LIMIT = 500
/** Extra recent reports (no shared facts) the model may compare semantically. */
const AI_POOL = 10

interface BugRow {
  id: string
  projectId: string
  createdAt: Date
  stepsToReproduce: string
  duplicateOfId: string | null
}
interface ProfileRow {
  bugId: string
  errorSignature: string | null
  urls: string[]
  endpoints: string[]
  stackFrames: string[]
  components: string[]
  testCaseId: string | null
}

function toFacts(p: ProfileRow, b: BugRow): MatchFacts {
  return {
    bugId: p.bugId,
    errorSignature: p.errorSignature,
    urls: p.urls,
    endpoints: p.endpoints,
    stackFrames: p.stackFrames,
    components: p.components,
    stepsKey: stepsFingerprint(b.stepsToReproduce),
    duplicateOfId: b.duplicateOfId,
    testCaseId: p.testCaseId,
  }
}

const BUG_SELECT = {
  id: true,
  projectId: true,
  createdAt: true,
  stepsToReproduce: true,
  duplicateOfId: true,
} as const

/** Pairs a person rejected, in either orientation. */
async function rejectedPartners(db: Db, bugId: string): Promise<Set<string>> {
  const rows = await db.triageMatch.findMany({
    where: { state: 'REJECTED', OR: [{ bugId }, { candidateBugId: bugId }] },
    select: { bugId: true, candidateBugId: true },
  })
  return new Set(rows.map((r) => (r.bugId === bugId ? r.candidateBugId : r.bugId)))
}

/** Reports already in the same issue as this one (they need no match). */
async function sameIssueBugs(db: Db, bugId: string): Promise<Set<string>> {
  const m = await db.triageIssueReport.findUnique({ where: { bugId }, select: { issueId: true } })
  if (!m) return new Set([bugId])
  const rows = await db.triageIssueReport.findMany({
    where: { issueId: m.issueId },
    select: { bugId: true },
  })
  return new Set(rows.map((r) => r.bugId))
}

async function loadSelf(db: Db, bugId: string) {
  const bug = await db.bug.findFirst({ where: { id: bugId, deletedAt: null }, select: BUG_SELECT })
  if (!bug) return null
  const profile = await db.triageReportProfile.findUnique({ where: { bugId } })
  return profile ? { bug, facts: toFacts(profile, bug) } : null
}

/**
 * Deterministic candidates for one report, strongest first. Same project,
 * not deleted, not already in this report's issue, not a rejected pair.
 * A report without a profile yet has no candidates.
 */
export async function findCandidates(
  bugId: string,
  limit = 20,
  db: Db = prisma,
): Promise<Verdict[]> {
  const self = await loadSelf(db, bugId)
  if (!self) return []
  const { bug, facts } = self
  const [excluded, rejected] = await Promise.all([
    sameIssueBugs(db, bugId),
    rejectedPartners(db, bugId),
  ])

  const or: Prisma.TriageReportProfileWhereInput[] = []
  if (facts.errorSignature) or.push({ errorSignature: facts.errorSignature })
  if (facts.endpoints.length) or.push({ endpoints: { hasSome: facts.endpoints } })
  if (facts.urls.length) or.push({ urls: { hasSome: facts.urls } })
  if (facts.stackFrames.length) or.push({ stackFrames: { hasSome: facts.stackFrames } })
  if (facts.components.length) or.push({ components: { hasSome: facts.components } })
  if (facts.testCaseId) or.push({ testCaseId: facts.testCaseId })
  // Duplicate links a person made on the bug itself.
  const linked = await db.bug.findMany({
    where: {
      projectId: bug.projectId,
      deletedAt: null,
      OR: [
        { duplicateOfId: bugId },
        ...(bug.duplicateOfId
          ? [{ id: bug.duplicateOfId }, { duplicateOfId: bug.duplicateOfId }]
          : []),
      ],
    },
    select: { id: true },
  })
  if (linked.length) or.push({ bugId: { in: linked.map((l) => l.id) } })
  // The same steps: the fingerprint is not stored, so it is worked out for the project's recent reports here.
  if (facts.stepsKey) {
    const recent = await db.bug.findMany({
      where: {
        projectId: bug.projectId,
        deletedAt: null,
        id: { notIn: [...excluded, ...rejected] },
        triageProfile: { isNot: null },
      },
      orderBy: { createdAt: 'desc' },
      take: SCAN_LIMIT,
      select: { id: true, stepsToReproduce: true },
    })
    const same = recent.filter((r) => stepsFingerprint(r.stepsToReproduce) === facts.stepsKey)
    if (same.length) or.push({ bugId: { in: same.map((r) => r.id) } })
  }
  if (or.length === 0) return []

  const profiles = await db.triageReportProfile.findMany({
    where: { projectId: bug.projectId, bugId: { notIn: [...excluded, ...rejected] }, OR: or },
    orderBy: { updatedAt: 'desc' },
    take: SCAN_LIMIT,
  })
  const bugs = await db.bug.findMany({
    where: { id: { in: profiles.map((p) => p.bugId) }, projectId: bug.projectId, deletedAt: null },
    select: BUG_SELECT,
  })
  const bugById = new Map(bugs.map((b) => [b.id, b]))
  const verdicts: Verdict[] = []
  for (const p of profiles) {
    const b = bugById.get(p.bugId)
    if (!b) continue
    const v = scoreDeterministic(facts, toFacts(p, b))
    if (v) verdicts.push(v)
  }
  return verdicts.sort(compareVerdicts).slice(0, limit)
}

/** The issue a report lives in, following merges to the surviving issue. */
async function liveIssueOf(db: Db, bugId: string) {
  const m = await db.triageIssueReport.findUnique({ where: { bugId }, select: { issueId: true } })
  let id = m?.issueId ?? null
  for (let hops = 0; id && hops < 10; hops++) {
    const issue = await db.triageIssue.findUnique({
      where: { id },
      select: { id: true, status: true, mergedIntoId: true, projectId: true },
    })
    if (!issue) return null
    if (issue.status !== 'MERGED') return issue
    id = issue.mergedIntoId
  }
  return null
}

/** Newer report first, so a pair always lands on the same row. */
function orient(a: BugRow, b: BugRow): [string, string] {
  const newerA =
    a.createdAt.getTime() > b.createdAt.getTime() ||
    (a.createdAt.getTime() === b.createdAt.getTime() && a.id > b.id)
  return newerA ? [a.id, b.id] : [b.id, a.id]
}

/**
 * Upsert match rows for one report. Skips INDEPENDENT verdicts, other
 * projects' and deleted bugs, and every pair a person already decided.
 * An AI verdict never replaces a deterministic exact match, and a rule
 * verdict replaces an AI one only when it is a stronger kind.
 * Returns the row id per candidate written (or already decided).
 */
export async function recordMatches(
  bugId: string,
  verdicts: Verdict[],
  runId?: string,
  db: Db = prisma,
  opts: { acceptExactFor?: string } = {},
): Promise<Map<string, string>> {
  const ids = new Map<string, string>()
  const keep = verdicts.filter((v) => v.kind !== 'INDEPENDENT' && v.candidateBugId !== bugId)
  if (keep.length === 0) return ids
  const self = await db.bug.findFirst({ where: { id: bugId, deletedAt: null }, select: BUG_SELECT })
  if (!self) return ids
  const others = await db.bug.findMany({
    where: {
      id: { in: keep.map((v) => v.candidateBugId) },
      projectId: self.projectId,
      deletedAt: null,
    },
    select: BUG_SELECT,
  })
  const otherById = new Map(others.map((o) => [o.id, o]))
  for (const v of keep) {
    const other = otherById.get(v.candidateBugId)
    if (!other) continue // another project, deleted, or unknown: never linked
    const [newer, older] = orient(self, other)
    const accept =
      opts.acceptExactFor === v.candidateBugId &&
      v.kind === 'EXACT_DUPLICATE' &&
      v.method === 'SYSTEM'
    const data = {
      kind: v.kind,
      method: v.method,
      confidence: Math.max(0, Math.min(100, Math.round(v.confidence))),
      signals: v.signals as unknown as Prisma.InputJsonValue,
      explanation: v.explanation,
      recommendationRunId: v.method === 'AI' ? (runId ?? null) : null,
      ...(accept ? { state: 'ACCEPTED' as const, decidedAt: new Date(), decidedById: null } : {}),
    }
    const existing = await db.triageMatch.findUnique({
      where: { bugId_candidateBugId: { bugId: newer, candidateBugId: older } },
    })
    if (!existing) {
      const row = await db.triageMatch.create({
        data: { projectId: self.projectId, bugId: newer, candidateBugId: older, ...data },
        select: { id: true },
      })
      ids.set(v.candidateBugId, row.id)
      continue
    }
    ids.set(v.candidateBugId, existing.id)
    if (existing.state === 'ACCEPTED' || existing.state === 'REJECTED') continue
    if (existing.kind === 'EXACT_DUPLICATE' && existing.method === 'SYSTEM' && v.method === 'AI')
      continue
    // Nor does a rule verdict replace an AI proposal it does not raise (re-analysis runs the rules again).
    if (
      existing.method === 'AI' &&
      v.method === 'SYSTEM' &&
      kindRank(v.kind) <= kindRank(existing.kind)
    )
      continue
    await db.triageMatch.update({
      where: { id: existing.id },
      data: { ...data, ...(accept ? {} : { state: 'PROPOSED' }) },
    })
  }
  return ids
}

/**
 * Put a newly normalised report into an issue, under the project lock so two
 * identical reports arriving together end up in one issue.
 * EXACT duplicate of a placed report -> attach (SYSTEM); attaching to a
 * FIXED/RETESTING/VERIFIED issue reopens it and records a recurrence.
 * Otherwise a new issue, with the other candidates left as proposals.
 */
export async function placeReport(
  bugId: string,
): Promise<{ issueId: string; created: boolean; attached: boolean; reopened: boolean }> {
  const bug = await prisma.bug.findFirst({
    where: { id: bugId, deletedAt: null },
    select: { projectId: true, createdAt: true },
  })
  if (!bug) throw new NotFoundError('Bug')
  return withProjectLock(bug.projectId, async (tx) => {
    const member = await tx.triageIssueReport.findUnique({
      where: { bugId },
      select: { issueId: true },
    })
    if (member) return { issueId: member.issueId, created: false, attached: false, reopened: false }

    const verdicts = await findCandidates(bugId, 20, tx)
    for (const v of verdicts) {
      if (v.kind !== 'EXACT_DUPLICATE') break // sorted strongest first
      const issue = await liveIssueOf(tx, v.candidateBugId)
      if (issue?.projectId !== bug.projectId) continue // not placed yet: it will find this one
      const ids = await recordMatches(bugId, verdicts, undefined, tx, {
        acceptExactFor: v.candidateBugId,
      })
      const matchId = ids.get(v.candidateBugId)
      // attachReport records the SYSTEM LINK_REPORT decision (BT1).
      await attachReport(tx, bugId, issue.id, { source: 'SYSTEM', matchId, note: v.explanation })
      // Triage is on request, so an older copy can arrive after the fix: only a
      // report filed after it counts as the defect coming back.
      let reopened = isFixedSide(issue.status)
      if (reopened) {
        const fixes = await tx.triageDecision.findMany({
          where: { issueId: issue.id, action: { in: ['MARK_FIXED', 'VERIFY'] } },
          orderBy: { createdAt: 'desc' },
          select: { action: true, createdAt: true },
        })
        const fix = fixes.find((f) => f.action === 'MARK_FIXED') ?? fixes[0]
        reopened = !fix || bug.createdAt > fix.createdAt
      }
      if (reopened) {
        await reopenAfterFix(tx, issue, {
          bugId,
          kind: 'RECURRED_AFTER_FIX',
          note: 'An exact duplicate was reported after the fix.',
        })
      }
      return { issueId: issue.id, created: false, attached: true, reopened }
    }

    const { issueId } = await createIssueForReport(tx, bugId, { source: 'SYSTEM' })
    await recordMatches(bugId, verdicts, undefined, tx)
    return { issueId, created: true, attached: false, reopened: false }
  })
}

/** A duplicate the AI is at least this sure of is merged without waiting for a person. */
export const AUTO_MERGE_CONFIDENCE = 85

/**
 * Merges the reports the AI is sure repeat this one (a SYSTEM link, undone by "separate"). Only issues nobody has acted on yet
 * (status NEW, no person's decision) take part, and one side must be a lone report: the lone one moves, the newer of two lone ones. Anything less sure
 * stays a proposal. Returns the issue the reports ended up in, or null when nothing was merged.
 */
export async function mergeConfidentDuplicates(bugId: string): Promise<string | null> {
  const bug = await prisma.bug.findFirst({
    where: { id: bugId, deletedAt: null },
    select: { projectId: true },
  })
  if (!bug) return null
  return withProjectLock(bug.projectId, async (tx) => {
    const rows = await tx.triageMatch.findMany({
      where: {
        projectId: bug.projectId,
        state: 'PROPOSED',
        method: 'AI',
        kind: { in: ['LIKELY_DUPLICATE', 'EXACT_DUPLICATE'] },
        confidence: { gte: AUTO_MERGE_CONFIDENCE },
        OR: [{ bugId }, { candidateBugId: bugId }],
      },
      orderBy: { confidence: 'desc' },
    })
    let into: string | null = null
    for (const m of rows) {
      const members = await tx.triageIssueReport.findMany({
        where: { bugId: { in: [m.bugId, m.candidateBugId] }, bug: { deletedAt: null } },
        select: {
          bugId: true,
          issueId: true,
          issue: { select: { status: true, firstReportedAt: true } },
        },
      })
      const [a, b] = members
      if (!a || !b || a.issueId === b.issueId) continue
      if (a.issue.status !== 'NEW' || b.issue.status !== 'NEW') continue
      // A person's severity, priority, assignee or title on a NEW issue would be lost in the merge.
      const decided = await tx.triageDecision.count({
        where: { issueId: { in: [a.issueId, b.issueId] }, source: 'HUMAN' },
      })
      if (decided > 0) continue
      const size = (issueId: string) =>
        tx.triageIssueReport.count({ where: { issueId, bug: { deletedAt: null } } })
      const [sizeA, sizeB] = [await size(a.issueId), await size(b.issueId)]
      if (sizeA > 1 && sizeB > 1) continue
      const aMoves =
        sizeA === 1 && (sizeB > 1 || a.issue.firstReportedAt >= b.issue.firstReportedAt)
      const [mover, target] = aMoves ? [a, b] : [b, a]
      await tx.triageMatch.update({
        where: { id: m.id },
        data: { state: 'ACCEPTED', decidedAt: new Date(), decidedById: null },
      })
      await attachReport(tx, mover.bugId, target.issueId, {
        source: 'SYSTEM',
        matchId: m.id,
        note: m.explanation,
      })
      into = target.issueId
    }
    return into
  })
}

/**
 * Ask the model which candidates describe the same defect (semantic
 * similarity, similar steps or symptoms, a shared root cause). Returns only
 * proposals that raise a pair; nothing is written here (recordMatches does).
 * A blocked or failed AI call returns [] and the caller records why.
 *
 * @param candidates deterministic verdicts (findCandidates); EXACT ones are
 *   settled and skipped. Recent reports in other issues are added so the
 *   model can spot same-defect reports with no shared technical facts.
 */
/** The slice of BT3's TriageAi this file uses (structural, so the real one fits). */
export interface CompareAi {
  compare(
    report: AnalysisInput,
    candidates: AnalysisInput[],
    ctx: { userId: string },
  ): Promise<{ ok: true; output: CompareOutput } | { ok: false; reason: string; message: string }>
}
export type BuildAnalysisInput = (issueId: string) => Promise<AnalysisInput>

export async function classifyWithAi(
  bugId: string,
  candidates: Verdict[],
  ai: CompareAi,
  userId: string,
  buildInput: BuildAnalysisInput = defaultBuildInput,
): Promise<Verdict[]> {
  const bug = await prisma.bug.findFirst({
    where: { id: bugId, deletedAt: null },
    select: { projectId: true },
  })
  if (!bug) return []
  const own = await prisma.triageIssueReport.findUnique({
    where: { bugId },
    select: { issueId: true },
  })
  if (!own) return []
  const [excluded, rejected] = await Promise.all([
    sameIssueBugs(prisma, bugId),
    rejectedPartners(prisma, bugId),
  ])

  const offered = candidates.filter(
    (v) =>
      v.kind !== 'EXACT_DUPLICATE' &&
      !excluded.has(v.candidateBugId) &&
      !rejected.has(v.candidateBugId),
  )
  const recent = await prisma.triageIssueReport.findMany({
    where: {
      projectId: bug.projectId,
      bugId: { notIn: [...excluded, ...rejected, ...candidates.map((c) => c.candidateBugId)] },
      bug: { deletedAt: null },
    },
    orderBy: { createdAt: 'desc' },
    take: AI_POOL,
    select: { bugId: true },
  })
  for (const r of recent) {
    offered.push({
      candidateBugId: r.bugId,
      kind: 'INDEPENDENT',
      method: 'SYSTEM',
      confidence: 0,
      signals: [],
      explanation: '',
    })
  }
  if (offered.length === 0) return []

  // One analysis input per candidate issue (BT2 builds it from one project's rows).
  const members = await prisma.triageIssueReport.findMany({
    where: {
      bugId: { in: offered.map((o) => o.candidateBugId) },
      projectId: bug.projectId,
      bug: { deletedAt: null },
    },
    select: { bugId: true, issueId: true },
  })
  const issueOf = new Map(members.map((m) => [m.bugId, m.issueId]))
  const placed = offered.filter((o) => issueOf.has(o.candidateBugId)) // unplaced reports have no input yet
  if (placed.length === 0) return []
  const report = await buildInput(own.issueId)
  // Strongest candidates first; the rest are left out once the AI route's input limit is reached.
  const inputs: AnalysisInput[] = []
  let size = JSON.stringify({ report, candidates: [] }).length
  for (const issueId of new Set(placed.map((o) => issueOf.get(o.candidateBugId)!))) {
    const input = await buildInput(issueId)
    const next = JSON.stringify(input).length + 1
    if (size + next > MAX_INPUT_CHARS) break
    size += next
    inputs.push(input)
  }
  const sent = new Set(inputs.map((i) => i.issueId))
  const shown = placed.filter((o) => sent.has(issueOf.get(o.candidateBugId)!))
  if (shown.length === 0) return []

  const res = await ai.compare(report, inputs, { userId })
  if (!res.ok) return []
  return mergeAiOverRules(shown, res.output.verdicts)
}

/** BT2's builder, without the history and test cases the compare prompt never cites. */
const defaultBuildInput: BuildAnalysisInput = (issueId) =>
  buildAnalysisInput(issueId, prisma, { compare: true })
