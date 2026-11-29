import {
  BugStatus,
  TriageDecisionAction,
  TriageIssueStatus,
  TriageMatchKind,
  TriageRecurrenceKind,
  TriageReviewState,
  TriageSource,
} from '@prisma/client'
import { prisma } from '../../../lib/prisma.js'
import { NotFoundError } from '../../../lib/errors.js'
import type { AnalysisHistory, HistoryView, ProjectHistory, Tx } from '../triage.types.js'
import {
  CONTEXT_MAX,
  CONTEXT_TEXT_MAX,
  HOT_AREA_MIN,
  REPEAT_ENV_MIN,
  SAME_EVENT_MS,
  SIMILAR_MAX,
  WINDOW_DAYS,
} from './constants.js'

/**
 * Historical intelligence, computed when read from rows that already exist:
 * TriageRecurrence, TriageDecision, the member bugs' own BugStatusHistory
 * (which reaches back before triage existed) and Bug.duplicateOfId.
 *
 * Read only. Nothing here writes, closes, downgrades, merges or moves anything;
 * history reaches priority only through the counts in `historySignals`, which
 * P2C turns into points that can only add. Every query is scoped to one project.
 */

type Db = Tx | typeof prisma
type Dimension = 'browser' | 'os' | 'device'

const DAY_MS = 86_400_000
const norm = (s: string) => s.trim().toLowerCase()
const clip = (s: string | null, max = CONTEXT_TEXT_MAX) =>
  s == null ? null : s.length <= max ? s : s.slice(0, max - 1) + '…'

/** The human decisions that are context for other issues (never used to lower anything). */
const CONTEXT_ACTIONS: TriageDecisionAction[] = [
  TriageDecisionAction.NOT_A_BUG,
  TriageDecisionAction.SET_SEVERITY,
  TriageDecisionAction.SET_PRIORITY,
  TriageDecisionAction.REJECT_MATCH,
  TriageDecisionAction.SEPARATE_REPORT,
]
/** A match to an issue in one of these states means "reported before". */
const SETTLED: TriageIssueStatus[] = [
  TriageIssueStatus.VERIFIED,
  TriageIssueStatus.NOT_A_BUG,
  TriageIssueStatus.MERGED,
]
const SETTLED_NOTE_ACTION: Partial<Record<TriageIssueStatus, TriageDecisionAction>> = {
  VERIFIED: TriageDecisionAction.VERIFY,
  NOT_A_BUG: TriageDecisionAction.NOT_A_BUG,
  MERGED: TriageDecisionAction.MERGE_ISSUE,
}
const LIVE_ROOT_CAUSE: TriageReviewState[] = [
  TriageReviewState.PROPOSED,
  TriageReviewState.ACCEPTED,
]

// ─── Member facts ────────────────────────────────────────────────────────────

interface Member {
  bugId: string
  issueId: string
  duplicateOfId: string | null
  /** Display text keyed by the normalised area (Feature.name + profile components). */
  areas: Map<string, string>
  errorSignature: string | null
  env: Record<Dimension, string | null>
}

/** Live member reports of the given issues (or of issues last reported since `since`). */
async function loadMembers(
  db: Db,
  projectId: string,
  scope: { issueIds: string[] } | { since: Date },
): Promise<Member[]> {
  if ('issueIds' in scope && scope.issueIds.length === 0) return []
  const rows = await db.triageIssueReport.findMany({
    where: {
      projectId,
      ...('issueIds' in scope
        ? { issueId: { in: scope.issueIds } }
        : { issue: { projectId, lastReportedAt: { gte: scope.since } } }),
      bug: { projectId, deletedAt: null },
    },
    // Oldest report first, so an area or environment is labelled the way it was first written.
    orderBy: [{ bug: { createdAt: 'asc' } }, { bugId: 'asc' }],
    select: {
      bugId: true,
      issueId: true,
      bug: {
        select: {
          duplicateOfId: true,
          feature: { select: { name: true, projectId: true } },
          triageProfile: {
            select: { projectId: true, components: true, errorSignature: true, environment: true },
          },
        },
      },
    },
  })
  return rows.map((r) => {
    const areas = new Map<string, string>()
    const add = (s: string | null | undefined) => {
      const t = s?.trim()
      if (t && !areas.has(norm(t))) areas.set(norm(t), t)
    }
    if (r.bug.feature?.projectId === projectId) add(r.bug.feature.name)
    const p = r.bug.triageProfile?.projectId === projectId ? r.bug.triageProfile : null
    for (const c of p?.components ?? []) add(c)
    const env = (p?.environment ?? {}) as Partial<Record<Dimension, unknown>>
    const pick = (k: Dimension) =>
      typeof env[k] === 'string' && env[k].trim() ? env[k].trim() : null
    return {
      bugId: r.bugId,
      issueId: r.issueId,
      duplicateOfId: r.bug.duplicateOfId,
      areas,
      errorSignature: p?.errorSignature ?? null,
      env: { browser: pick('browser'), os: pick('os'), device: pick('device') },
    }
  })
}

function byIssue(members: Member[]): Map<string, Member[]> {
  const out = new Map<string, Member[]>()
  for (const m of members) out.set(m.issueId, [...(out.get(m.issueId) ?? []), m])
  return out
}

/** Accepted ROOT_CAUSE recommendations of the project, newest decision first, keyed to their issue. */
async function acceptedRootCauses(db: Db, projectId: string) {
  const recs = await db.triageRecommendation.findMany({
    where: {
      projectId,
      kind: 'ROOT_CAUSE',
      state: TriageReviewState.ACCEPTED,
      OR: [{ issueId: { not: null } }, { bug: { projectId, deletedAt: null } }],
    },
    orderBy: [{ decidedAt: 'desc' }, { createdAt: 'desc' }],
    select: {
      id: true,
      issueId: true,
      bugId: true,
      value: true,
      decidedById: true,
      decidedAt: true,
      createdAt: true,
    },
  })
  const bugIds = recs.filter((r) => !r.issueId && r.bugId).map((r) => r.bugId!)
  const membership = bugIds.length
    ? await db.triageIssueReport.findMany({
        where: { projectId, bugId: { in: bugIds } },
        select: { bugId: true, issueId: true },
      })
    : []
  const issueOfBug = new Map(membership.map((m) => [m.bugId, m.issueId]))
  const out = new Map<
    string,
    { hypothesis: string; component: string | null; byId: string | null; at: Date }
  >()
  for (const r of recs) {
    const issueId = r.issueId ?? (r.bugId ? issueOfBug.get(r.bugId) : undefined)
    if (!issueId || out.has(issueId)) continue
    const v = (r.value ?? {}) as { hypothesis?: unknown; component?: unknown }
    const component =
      typeof v.component === 'string' && v.component.trim() ? v.component.trim() : null
    out.set(issueId, {
      hypothesis: typeof v.hypothesis === 'string' ? v.hypothesis : '',
      component,
      byId: r.decidedById,
      at: r.decidedAt ?? r.createdAt,
    })
  }
  return out
}

// ─── Reopen / return events ──────────────────────────────────────────────────

type Reopen = HistoryView['reopened'][number]
type Returned = HistoryView['returnedAfterFix'][number]
interface Events {
  recurrences: HistoryView['recurrences']
  reopened: Reopen[]
  returnedAfterFix: Returned[]
}

const VIA_RANK: Record<Reopen['via'], number> = { decision: 0, bugHistory: 1, recurrence: 2 }

/** Reopen rows written by one action (decision + recurrence + bug history) count once. */
function collapse(raw: Reopen[]): Reopen[] {
  const sorted = [...raw].sort((a, b) => a.at.getTime() - b.at.getTime())
  const out: Reopen[] = []
  let cluster: Reopen[] = []
  const flush = () => {
    if (!cluster.length) return
    const rep = [...cluster].sort((a, b) => VIA_RANK[a.via] - VIA_RANK[b.via])[0]!
    out.push({
      at: cluster[0]!.at,
      via: rep.via,
      byId: rep.byId ?? cluster.find((e) => e.byId)?.byId ?? null,
      bugId: rep.bugId ?? cluster.find((e) => e.bugId)?.bugId ?? null,
    })
    cluster = []
  }
  for (const e of sorted) {
    if (cluster.length && e.at.getTime() - cluster[0]!.at.getTime() > SAME_EVENT_MS) flush()
    cluster.push(e)
  }
  flush()
  return out
}

const days = (from: Date | null, to: Date) =>
  from ? Math.floor((to.getTime() - from.getTime()) / DAY_MS) : null

/** Recurrences, reopen events and returns after a fix, for many issues of one project at once. */
async function loadEvents(db: Db, projectId: string, members: Member[], issueIds: string[]) {
  const out = new Map<string, Events>(
    issueIds.map((id) => [id, { recurrences: [], reopened: [], returnedAfterFix: [] }]),
  )
  if (!issueIds.length) return out
  const issueOfBug = new Map(members.map((m) => [m.bugId, m.issueId]))
  const liveBugIds = [...issueOfBug.keys()]

  const [recurrences, decisions, history] = await Promise.all([
    db.triageRecurrence.findMany({
      where: { projectId, issueId: { in: issueIds }, bug: { projectId, deletedAt: null } },
      orderBy: { createdAt: 'asc' },
      select: { issueId: true, bugId: true, kind: true, createdAt: true },
    }),
    db.triageDecision.findMany({
      where: {
        projectId,
        issueId: { in: issueIds },
        action: {
          in: [
            TriageDecisionAction.REOPEN,
            TriageDecisionAction.MARK_FIXED,
            TriageDecisionAction.VERIFY,
          ],
        },
        OR: [{ bugId: null }, { bug: { projectId, deletedAt: null } }],
      },
      orderBy: { createdAt: 'asc' },
      select: { issueId: true, action: true, actorId: true, bugId: true, createdAt: true },
    }),
    // The member bugs' own workflow, including the years before triage existed.
    liveBugIds.length
      ? db.bugStatusHistory.findMany({
          where: { bugId: { in: liveBugIds }, bug: { projectId, deletedAt: null } },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: {
            bugId: true,
            changedById: true,
            fromStatus: true,
            toStatus: true,
            createdAt: true,
          },
        })
      : Promise.resolve([]),
  ])

  const rawReopens = new Map<string, Reopen[]>(issueIds.map((id) => [id, []]))
  for (const r of recurrences) {
    const ev = out.get(r.issueId)!
    const row = ev.recurrences.find((x) => x.kind === r.kind)
    if (row) {
      row.count += 1
      row.lastAt = r.createdAt
    } else ev.recurrences.push({ kind: r.kind, count: 1, lastAt: r.createdAt })
    if (r.kind === TriageRecurrenceKind.REOPENED) {
      rawReopens
        .get(r.issueId)!
        .push({ at: r.createdAt, byId: null, via: 'recurrence', bugId: r.bugId })
    } else {
      // A new report matched a fixed issue: it returned after the latest fix before it.
      const before = decisions.filter((d) => d.issueId === r.issueId && d.createdAt <= r.createdAt)
      const fix =
        before.filter((d) => d.action === TriageDecisionAction.MARK_FIXED).at(-1) ??
        before.filter((d) => d.action === TriageDecisionAction.VERIFY).at(-1)
      ev.returnedAfterFix.push({
        bugId: r.bugId,
        fixedAt: fix?.createdAt ?? null,
        returnedAt: r.createdAt,
        daysToReturn: days(fix?.createdAt ?? null, r.createdAt),
      })
    }
  }
  for (const d of decisions) {
    if (d.action !== TriageDecisionAction.REOPEN) continue
    rawReopens
      .get(d.issueId)!
      .push({ at: d.createdAt, byId: d.actorId, via: 'decision', bugId: d.bugId })
  }

  // A member bug's own REOPENED row is a return after fix when it left FIXED/VERIFIED
  // (or, with no recorded from-status, when the bug had been fixed before). The rule
  // reads only the row and earlier rows, so adding history never removes a return.
  const fixedRows = new Map<string, { at: Date; fixed: boolean }[]>()
  const isFixedSide = (s: BugStatus | null) => s === BugStatus.FIXED || s === BugStatus.VERIFIED
  for (const h of history) {
    const issueId = issueOfBug.get(h.bugId)
    if (!issueId) continue
    if (isFixedSide(h.toStatus)) {
      fixedRows.set(h.bugId, [
        ...(fixedRows.get(h.bugId) ?? []),
        { at: h.createdAt, fixed: h.toStatus === BugStatus.FIXED },
      ])
      continue
    }
    if (h.toStatus !== BugStatus.REOPENED) continue
    rawReopens
      .get(issueId)!
      .push({ at: h.createdAt, byId: h.changedById, via: 'bugHistory', bugId: h.bugId })
    const before = fixedRows.get(h.bugId) ?? []
    if (!(isFixedSide(h.fromStatus) || (h.fromStatus == null && before.length > 0))) continue
    // The fix it came back from: the latest FIXED before it, else the latest VERIFIED.
    const fixedAt = (before.filter((r) => r.fixed).at(-1) ?? before.at(-1))?.at ?? null
    out.get(issueId)!.returnedAfterFix.push({
      bugId: h.bugId,
      fixedAt,
      returnedAt: h.createdAt,
      daysToReturn: days(fixedAt, h.createdAt),
    })
  }

  for (const [id, raw] of rawReopens) out.get(id)!.reopened = collapse(raw)
  for (const ev of out.values())
    ev.returnedAfterFix.sort((a, b) => a.returnedAt.getTime() - b.returnedAt.getTime())
  return out
}

// ─── Window statistics (areas, environments) ─────────────────────────────────

interface WindowStats {
  members: Member[]
  areas: Map<string, { area: string; issues: Set<string>; reports: number; reopened: Set<string> }>
  envs: Map<string, { dimension: Dimension; value: string; issues: Set<string>; reports: number }>
}

async function windowStats(db: Db, projectId: string, now: Date): Promise<WindowStats> {
  const since = new Date(now.getTime() - WINDOW_DAYS * DAY_MS)
  const members = await loadMembers(db, projectId, { since })
  const issueIds = [...new Set(members.map((m) => m.issueId))]
  const events = await loadEvents(db, projectId, members, issueIds)

  const areas: WindowStats['areas'] = new Map()
  const envs: WindowStats['envs'] = new Map()
  for (const m of members) {
    const reopened = (events.get(m.issueId)?.reopened.length ?? 0) > 0
    for (const [key, label] of m.areas) {
      const a = areas.get(key) ?? {
        area: label,
        issues: new Set(),
        reports: 0,
        reopened: new Set(),
      }
      a.issues.add(m.issueId)
      a.reports += 1
      if (reopened) a.reopened.add(m.issueId)
      areas.set(key, a)
    }
    for (const dimension of ['browser', 'os', 'device'] as const) {
      const value = m.env[dimension]
      if (!value) continue
      const key = `${dimension}:${norm(value)}`
      const e = envs.get(key) ?? { dimension, value, issues: new Set(), reports: 0 }
      e.issues.add(m.issueId)
      e.reports += 1
      envs.set(key, e)
    }
  }
  return { members, areas, envs }
}

// ─── Related issues (shared component or error signature) ────────────────────

interface Keys {
  components: Set<string>
  signatures: Set<string>
}

function keysOf(members: Member[], extraComponents: (string | null | undefined)[] = []): Keys {
  const components = new Set<string>()
  const signatures = new Set<string>()
  for (const m of members) {
    for (const k of m.areas.keys()) components.add(k)
    if (m.errorSignature) signatures.add(m.errorSignature)
  }
  for (const c of extraComponents) if (c?.trim()) components.add(norm(c))
  return { components, signatures }
}

const sharesSignature = (a: Keys, b: Keys) => [...b.signatures].some((s) => a.signatures.has(s))
const sharesComponent = (a: Keys, b: Keys) => [...b.components].some((c) => a.components.has(c))

// ─── Public API ──────────────────────────────────────────────────────────────

/** What P2C may add points for. Counts only ever grow as history grows. */
export interface HistorySignals {
  recurrenceCount: number
  reopenedCount: number
  returnedAfterFixCount: number
}

/** History counts for many issues of one project (ids from another project are ignored). */
export async function historySignals(
  projectId: string,
  issueIds: string[],
  db: Db = prisma,
): Promise<Map<string, HistorySignals>> {
  const ids = (
    await db.triageIssue.findMany({
      where: { projectId, id: { in: issueIds } },
      select: { id: true },
    })
  ).map((i) => i.id)
  const members = await loadMembers(db, projectId, { issueIds: ids })
  const events = await loadEvents(db, projectId, members, ids)
  return new Map(
    [...events].map(([id, ev]) => [
      id,
      {
        recurrenceCount: ev.recurrences.reduce((n, r) => n + r.count, 0),
        reopenedCount: ev.reopened.length,
        returnedAfterFixCount: ev.returnedAfterFix.length,
      },
    ]),
  )
}

interface Loaded {
  view: HistoryView
  related: {
    id: string
    reference: string
    title: string
    status: TriageIssueStatus
    severity: HistoryIssue['severity']
    priority: HistoryIssue['priority']
    rootCause: string | null
    component: string | null
    lastReportedAt: Date
  }[]
  decisions: AnalysisHistory['decisions']
}
type HistoryIssue = AnalysisHistory['issues'][number]

async function load(issueId: string, db: Db, now: Date): Promise<Loaded> {
  const issue = await db.triageIssue.findUnique({
    where: { id: issueId },
    select: { id: true, projectId: true },
  })
  if (!issue) throw new NotFoundError('Triage issue')
  const projectId = issue.projectId

  const [members, stats, accepted, ownRootCause] = await Promise.all([
    loadMembers(db, projectId, { issueIds: [issueId] }),
    windowStats(db, projectId, now),
    acceptedRootCauses(db, projectId),
    db.triageRecommendation.findMany({
      where: { projectId, issueId, kind: 'ROOT_CAUSE', state: { in: LIVE_ROOT_CAUSE } },
      select: { value: true },
    }),
  ])
  const events = (await loadEvents(db, projectId, members, [issueId])).get(issueId)!
  const ownComponents = ownRootCause
    .map((r) => (r.value as { component?: unknown })?.component)
    .filter((c): c is string => typeof c === 'string')
  const mine = keysOf(members, ownComponents)
  const memberIds = new Set(members.map((m) => m.bugId))

  // Candidate other issues: those with a root cause, a context decision, or a link to a member.
  const [withRootCause, decisionIssues, matches, duplicateTargets] = await Promise.all([
    db.triageIssue.findMany({
      where: { projectId, id: { not: issueId }, rootCause: { not: null } },
      select: { id: true },
    }),
    db.triageDecision.findMany({
      where: {
        projectId,
        issueId: { not: issueId },
        source: TriageSource.HUMAN,
        action: { in: CONTEXT_ACTIONS },
      },
      distinct: ['issueId'],
      select: { issueId: true },
    }),
    memberIds.size
      ? db.triageMatch.findMany({
          where: {
            projectId,
            state: { not: TriageReviewState.REJECTED },
            kind: { not: TriageMatchKind.INDEPENDENT },
            OR: [{ bugId: { in: [...memberIds] } }, { candidateBugId: { in: [...memberIds] } }],
            bug: { projectId, deletedAt: null },
            candidateBug: { projectId, deletedAt: null },
          },
          select: { bugId: true, candidateBugId: true },
        })
      : Promise.resolve([]),
    (() => {
      const targets = members
        .map((m) => m.duplicateOfId)
        .filter((t): t is string => !!t && !memberIds.has(t))
      return targets.length
        ? db.triageIssueReport.findMany({
            where: {
              projectId,
              bugId: { in: targets },
              issueId: { not: issueId },
              bug: { projectId, deletedAt: null },
            },
            select: { issueId: true },
          })
        : Promise.resolve([])
    })(),
  ])
  const matchedBugIds = matches
    .flatMap((m) => [m.bugId, m.candidateBugId])
    .filter((b) => !memberIds.has(b))
  const matchedIssues = matchedBugIds.length
    ? await db.triageIssueReport.findMany({
        where: { projectId, bugId: { in: matchedBugIds }, issueId: { not: issueId } },
        select: { issueId: true },
      })
    : []

  const candidateIds = [
    ...new Set([
      ...withRootCause.map((i) => i.id),
      ...accepted.keys(),
      ...decisionIssues.map((d) => d.issueId),
      ...matchedIssues.map((m) => m.issueId),
      ...duplicateTargets.map((d) => d.issueId),
    ]),
  ].filter((id) => id !== issueId)
  const [candidates, candidateMembers] = await Promise.all([
    db.triageIssue.findMany({
      where: { projectId, id: { in: candidateIds } },
      select: {
        id: true,
        reference: true,
        title: true,
        status: true,
        severity: true,
        priority: true,
        rootCause: true,
        updatedAt: true,
        lastReportedAt: true,
      },
    }),
    loadMembers(db, projectId, { issueIds: candidateIds }),
  ])
  const membersOf = byIssue(candidateMembers)
  const info = new Map(candidates.map((c) => [c.id, c]))

  // Previously reported: a member marked duplicate of a report elsewhere, or matched to a settled issue.
  const previously: HistoryView['previouslyReported'] = []
  const pushPrev = (id: string, via: 'duplicateOf' | 'match') => {
    const c = info.get(id)
    if (!c || previously.some((p) => p.issueId === id)) return
    if (via === 'match' && !SETTLED.includes(c.status)) return
    previously.push({ issueId: id, reference: c.reference, status: c.status, via, note: null })
  }
  for (const d of duplicateTargets) pushPrev(d.issueId, 'duplicateOf')
  for (const m of matchedIssues) pushPrev(m.issueId, 'match')
  if (previously.length) {
    const notes = await db.triageDecision.findMany({
      where: { projectId, issueId: { in: previously.map((p) => p.issueId) } },
      orderBy: { createdAt: 'desc' },
      select: { issueId: true, action: true, note: true },
    })
    for (const p of previously) {
      const action = SETTLED_NOTE_ACTION[p.status]
      p.note = notes.find((n) => n.issueId === p.issueId && n.action === action)?.note ?? null
    }
  }

  // Similar root causes: equal accepted component, or a shared error signature.
  const editDecisions = withRootCause.length
    ? await db.triageDecision.findMany({
        where: {
          projectId,
          issueId: { in: withRootCause.map((i) => i.id) },
          action: TriageDecisionAction.EDIT,
          source: TriageSource.HUMAN,
        },
        orderBy: { createdAt: 'desc' },
        select: { issueId: true, actorId: true, toValue: true, createdAt: true },
      })
    : []
  const similar: HistoryView['similarRootCauses'] = []
  for (const c of candidates) {
    const acc = accepted.get(c.id)
    const rootCause = c.rootCause ?? acc?.hypothesis ?? null
    if (!rootCause) continue
    const theirs = keysOf(membersOf.get(c.id) ?? [])
    const byComponent = !!acc?.component && mine.components.has(norm(acc.component))
    if (!byComponent && !sharesSignature(mine, theirs)) continue
    const edit = editDecisions.find(
      (d) =>
        d.issueId === c.id &&
        d.toValue &&
        typeof d.toValue === 'object' &&
        'rootCause' in d.toValue,
    )
    // A person typed it (EDIT), or accepted the AI's hypothesis; whichever set the text shown.
    const typed = c.rootCause != null && c.rootCause !== acc?.hypothesis && edit
    similar.push({
      issueId: c.id,
      reference: c.reference,
      rootCause,
      component: acc?.component ?? null,
      acceptedById: typed ? edit.actorId : (acc?.byId ?? edit?.actorId ?? null),
      at: typed ? edit.createdAt : (acc?.at ?? edit?.createdAt ?? c.updatedAt),
    })
  }
  similar.sort((a, b) => b.at.getTime() - a.at.getTime())

  // Related issues for context: share a component (incl. an accepted root-cause component) or a signature.
  const related = candidates
    .filter((c) => {
      const theirs = keysOf(membersOf.get(c.id) ?? [], [accepted.get(c.id)?.component])
      return sharesComponent(mine, theirs) || sharesSignature(mine, theirs)
    })
    .map((c) => c.id)
  const decisions = related.length
    ? await db.triageDecision.findMany({
        where: {
          projectId,
          issueId: { in: related },
          source: TriageSource.HUMAN,
          action: { in: CONTEXT_ACTIONS },
          OR: [{ bugId: null }, { bug: { projectId, deletedAt: null } }],
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: CONTEXT_MAX,
        select: {
          id: true,
          issueId: true,
          action: true,
          note: true,
          toValue: true,
          createdAt: true,
        },
      })
    : []

  // Areas and environments of this issue, counted over the window.
  const areas: HistoryView['areas'] = [...mine.components]
    .map((k) => stats.areas.get(k))
    .filter((a): a is NonNullable<typeof a> => !!a && a.issues.size >= HOT_AREA_MIN)
    .map((a) => ({ area: a.area, issueCount: a.issues.size, reopenedCount: a.reopened.size }))
    .sort((a, b) => b.issueCount - a.issueCount || a.area.localeCompare(b.area))
  const environments: HistoryView['environments'] = []
  const seenEnv = new Set<string>()
  for (const m of members) {
    for (const dimension of ['browser', 'os', 'device'] as const) {
      const value = m.env[dimension]
      const key = value ? `${dimension}:${norm(value)}` : null
      if (!key || seenEnv.has(key)) continue
      seenEnv.add(key)
      const others = new Set(stats.envs.get(key)?.issues ?? [])
      others.delete(issueId)
      if (others.size + 1 >= REPEAT_ENV_MIN) {
        environments.push({
          dimension,
          value: stats.envs.get(key)?.value ?? value!,
          otherIssueCount: others.size,
        })
      }
    }
  }

  const acceptedComponent = (id: string) => accepted.get(id)?.component ?? null
  const relatedRows = [
    ...previously.map((p) => p.issueId),
    ...similar.map((s) => s.issueId),
    ...related,
  ]
    .filter((id, i, all) => all.indexOf(id) === i)
    .map((id) => info.get(id)!)
    .map((c) => ({
      id: c.id,
      reference: c.reference,
      title: c.title,
      status: c.status,
      severity: c.severity,
      priority: c.priority,
      rootCause: c.rootCause ?? accepted.get(c.id)?.hypothesis ?? null,
      component: acceptedComponent(c.id),
      lastReportedAt: c.lastReportedAt,
    }))

  return {
    view: {
      recurrences: events.recurrences,
      reopened: events.reopened,
      returnedAfterFix: events.returnedAfterFix,
      previouslyReported: previously,
      similarRootCauses: similar.slice(0, SIMILAR_MAX),
      areas,
      environments,
      priorDecisions: decisions.map((d) => ({
        decisionId: d.id,
        issueId: d.issueId,
        action: d.action,
        note: d.note,
        at: d.createdAt,
      })),
    },
    related: relatedRows,
    decisions: decisions.map((d) => ({
      id: d.id,
      issueId: d.issueId,
      action: d.action,
      note: clip(d.note),
      toValue: d.toValue ?? null,
      createdAt: d.createdAt,
    })),
  }
}

/** The history of one issue, from its own project only. */
export async function loadHistory(issueId: string, db?: Tx): Promise<HistoryView> {
  return (await load(issueId, db ?? prisma, new Date())).view
}

/** The small, fenced history block the AI reads: related issues and this project's human decisions. */
export async function historyContextFor(issueId: string): Promise<AnalysisHistory> {
  const { related, decisions } = await load(issueId, prisma, new Date())
  return {
    issues: related.slice(0, CONTEXT_MAX).map((r) => ({
      id: r.id,
      reference: r.reference,
      title: clip(r.title)!,
      status: r.status,
      rootCause: clip(r.rootCause),
      component: r.component,
      severity: r.severity,
      priority: r.priority,
    })),
    decisions,
  }
}

/** Project-wide history: hot areas, repeated environments and recurring issues. */
export async function projectHistory(projectId: string): Promise<ProjectHistory> {
  const db = prisma
  const [stats, recurring] = await Promise.all([
    windowStats(db, projectId, new Date()),
    db.triageRecurrence.groupBy({
      by: ['issueId'],
      where: { projectId, issue: { projectId }, bug: { projectId, deletedAt: null } },
      _count: { _all: true },
      _max: { createdAt: true },
    }),
  ])
  const refs = recurring.length
    ? await db.triageIssue.findMany({
        where: { projectId, id: { in: recurring.map((r) => r.issueId) } },
        select: { id: true, reference: true },
      })
    : []
  const refOf = new Map(refs.map((r) => [r.id, r.reference]))
  return {
    areas: [...stats.areas.values()]
      .filter((a) => a.issues.size >= HOT_AREA_MIN)
      .map((a) => ({
        area: a.area,
        issueCount: a.issues.size,
        reportCount: a.reports,
        reopenedCount: a.reopened.size,
      }))
      .sort((a, b) => b.issueCount - a.issueCount || a.area.localeCompare(b.area)),
    environments: [...stats.envs.values()]
      .filter((e) => e.issues.size >= REPEAT_ENV_MIN)
      .map((e) => ({
        dimension: e.dimension,
        value: e.value,
        issueCount: e.issues.size,
        reportCount: e.reports,
      }))
      .sort((a, b) => b.issueCount - a.issueCount || a.value.localeCompare(b.value)),
    recurring: recurring
      .filter((r) => refOf.has(r.issueId))
      .map((r) => ({
        issueId: r.issueId,
        reference: refOf.get(r.issueId)!,
        count: r._count._all,
        lastAt: r._max.createdAt!,
      }))
      .sort((a, b) => b.count - a.count || b.lastAt.getTime() - a.lastAt.getTime()),
    windowDays: WINDOW_DAYS,
  }
}
