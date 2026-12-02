/**
 * Triage on request: where each report of a project stands, and starting it
 * for every report that is new or updated. Nothing here is stored: the state comes
 * from the runs, the memberships and the content fingerprint triage keeps.
 * `triage.service` must not import this file: runs → match → it is a cycle.
 */
import { Role, TriageRunKind, TriageRunStatus } from '@prisma/client'
import { prisma } from '../../../lib/prisma.js'
import { NotFoundError, ValidationError } from '../../../lib/errors.js'
import { getTriageAi, type AiKeys } from '../ai/index.js'
import { projectAccess, requirePlatform } from '../triage.service.js'
import { contentHashOf } from '../ingest/extract.js'
import { loadBugsForTriage } from '../ingest/normalise.js'
import { scheduleRun, settleStaleRuns } from '../lifecycle/runs.js'
import { AUTO_MERGE_CONFIDENCE, mergeConfidentDuplicates } from '../match/match.service.js'
import type { BugTriageState, TriageStateView } from '../triage.types.js'

/**
 * shortcut: one click starts at most this many, so the request stays short;
 * the button is pressed again for the rest. A job queue would lift it.
 */
export const TRIAGE_BATCH = 100

const STEPS = ['Reading the report', 'AI analysis', 'Checking for duplicates'] as const

const isOpen = (r: { status: TriageRunStatus }) =>
  r.status === TriageRunStatus.QUEUED || r.status === TriageRunStatus.RUNNING

/** Every live report of the project with its triage state, oldest first. */
export async function bugStates(projectId: string): Promise<BugTriageState[]> {
  const [bugs, runs] = await Promise.all([
    prisma.bug.findMany({
      where: { projectId, deletedAt: null },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        reportedById: true,
        triageMembership: { select: { issueId: true } },
        triageProfile: { select: { contentHash: true } },
      },
    }),
    prisma.triageRun.findMany({
      where: { projectId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        kind: true,
        status: true,
        bugId: true,
        issueId: true,
        message: true,
        startedAt: true,
        createdAt: true,
      },
    }),
  ])
  const members = bugs.filter((b) => b.triageMembership).map((b) => b.id)
  const [contents, comments, matching] = await Promise.all([
    loadBugsForTriage(members),
    prisma.bugComment.findMany({
      where: { bugId: { in: members }, isInternal: false },
      select: { bugId: true, authorId: true, createdAt: true },
    }),
    // A running analysis that already stored its suggestions is on its last step.
    prisma.triageRecommendation.findMany({
      where: { runId: { in: runs.filter(isOpen).map((r) => r.id) } },
      distinct: ['runId'],
      select: { runId: true },
    }),
  ])
  const hashes = new Map(contents.map((c) => [c.id, contentHashOf(c)]))
  // Newest first within each: an INGEST belongs to its report, an ANALYSE to its issue.
  const byTarget = new Map<string, typeof runs>()
  for (const r of runs) {
    const key = r.kind === TriageRunKind.INGEST ? r.bugId : r.issueId
    if (!key) continue
    const list = byTarget.get(key)
    if (list) list.push(r)
    else byTarget.set(key, [r])
  }
  const suggested = new Set(matching.map((m) => m.runId))

  return bugs.map((bug): BugTriageState => {
    const issueId = bug.triageMembership?.issueId ?? null
    const base = { bugId: bug.id, issueId, step: null, stepLabel: null, message: null }
    const mine = [
      ...(byTarget.get(bug.id) ?? []),
      ...(issueId ? (byTarget.get(issueId) ?? []) : []),
    ]
    const open = mine.find(isOpen)
    if (open) {
      const step =
        open.kind === TriageRunKind.INGEST ? 1 : suggested.has(open.id) ? 3 : (2 as const)
      const waiting = open.status === TriageRunStatus.QUEUED
      return { ...base, state: 'running', step, stepLabel: waiting ? 'Waiting' : STEPS[step - 1]! }
    }
    if (!issueId) {
      // A report whose placement failed is still new: Triage all takes it again.
      const failed = mine.find((r) => r.status === TriageRunStatus.FAILED)
      return { ...base, state: 'none', message: failed?.message ?? null }
    }
    const last = mine.find((r) => r.kind === TriageRunKind.ANALYSE)
    // Never analysed in this issue: the report was separated or linked into it by hand.
    if (!last) return { ...base, state: 'changed' }
    if (last.status !== TriageRunStatus.DONE) {
      return { ...base, state: 'failed', message: last.message }
    }
    const since = last.startedAt ?? last.createdAt
    const changed =
      bug.triageProfile?.contentHash !== hashes.get(bug.id) ||
      comments.some(
        (c) => c.bugId === bug.id && c.authorId === bug.reportedById && c.createdAt > since,
      )
    return { ...base, state: changed ? 'changed' : 'done' }
  })
}

/** Where each report stands and what triage has done. 404 without triage.read. */
export async function getState(
  user: Express.AuthenticatedUser,
  projectId: string,
): Promise<TriageStateView> {
  const access = await projectAccess(user, projectId)
  if (!access) throw new NotFoundError('Project')
  const { platform } = access
  await settleStaleRuns()
  const all = await bugStates(projectId)
  const issueIds = [...new Set(all.flatMap((b) => b.issueId ?? []))]
  const [possibleDuplicates, lastRun] = await Promise.all([
    prisma.triageMatch.count({
      where: { projectId, state: 'PROPOSED', bug: { deletedAt: null } },
    }),
    prisma.triageRun.findFirst({
      where: { projectId, kind: TriageRunKind.ANALYSE, status: TriageRunStatus.DONE },
      orderBy: { finishedAt: 'desc' },
      select: { finishedAt: true },
    }),
  ])
  const count = (state: BugTriageState['state']) => all.filter((b) => b.state === state).length
  const reasons = all.flatMap((b) => (b.state === 'failed' && b.message ? [b.message] : []))
  const summary = {
    reports: all.filter((b) => b.issueId).length,
    issues: issueIds.length,
    possibleDuplicates,
    analysed: count('done') + count('changed'),
    running: count('running'),
    failed: count('failed'),
    changed: count('changed'),
    notTriaged: count('none'),
    // The most common reason; reasons mention AI keys, so only the platform side reads one.
    failureReason: platform ? mostCommon(reasons) : null,
    lastAnalysedAt: lastRun?.finishedAt ?? null,
  }
  if (platform) {
    const progress = summary.running > 0 ? await batchProgress(projectId) : null
    return { canRun: true, bugs: all, summary, progress }
  }
  const bugs = all.map((b) => ({ ...b, message: null }))
  if (user.role !== Role.CUSTOMER) return { canRun: false, bugs, summary, progress: null }
  // A customer sees what was triaged, and nothing about what is pending or went wrong.
  return {
    canRun: false,
    bugs: bugs
      .filter((b) => b.issueId)
      .map((b) => ({ ...b, state: 'done' as const, step: null, stepLabel: null })),
    summary: { ...summary, running: 0, failed: 0, changed: 0, notTriaged: 0 },
    progress: null,
  }
}

/** A new report's INGEST queues its ANALYSE as it ends, so the two runs of one report are one chain. */
const CHAIN_MS = 5_000

/**
 * How far the Triage all in progress has got: its reports (each counted once, whether it is still being placed or being analysed)
 * and how many of them have no open run left. The batch starts where its oldest open report's chain started; a click creates all its
 * first runs together, so the reports that already finished sit just before that.
 */
async function batchProgress(projectId: string): Promise<{ done: number; total: number } | null> {
  const runs = await prisma.triageRun.findMany({
    where: { projectId, createdAt: { gt: new Date(Date.now() - 12 * 3_600_000) } },
    select: {
      kind: true,
      status: true,
      bugId: true,
      issueId: true,
      createdAt: true,
      finishedAt: true,
    },
  })
  const open = runs.filter(isOpen)
  if (open.length === 0) return null
  const startOf = (r: (typeof runs)[number]) => {
    const parent =
      r.kind === TriageRunKind.ANALYSE
        ? runs.find(
            (p) =>
              p.kind === TriageRunKind.INGEST &&
              p.bugId === r.bugId &&
              p.finishedAt &&
              Math.abs(p.finishedAt.getTime() - r.createdAt.getTime()) <= CHAIN_MS,
          )
        : undefined
    return (parent ?? r).createdAt.getTime()
  }
  const from = Math.min(...open.map(startOf)) - CHAIN_MS
  const key = (r: (typeof runs)[number]) => r.bugId ?? r.issueId
  const batch = new Set(runs.filter((r) => r.createdAt.getTime() >= from).map(key))
  const still = new Set(open.map(key))
  return { done: batch.size - still.size, total: batch.size }
}

function mostCommon(values: string[]): string | null {
  const n = new Map<string, number>()
  for (const v of values) n.set(v, (n.get(v) ?? 0) + 1)
  return [...n].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null
}

/** The AI keys the caller may run triage on, and the one in use. Platform side only. */
export async function getAiKeys(
  user: Express.AuthenticatedUser,
  projectId: string,
): Promise<AiKeys> {
  const access = await projectAccess(user, projectId)
  if (!access) throw new NotFoundError('Project')
  requirePlatform(access, 'run triage')
  return getTriageAi().keys(user.id)
}

/** Makes `keyId` the caller's chosen AI key (the same choice as AI Studio's Settings, AI keys), or refuses. */
async function useKey(userId: string, keyId: string): Promise<void> {
  const chosen = await getTriageAi().keys(userId, keyId)
  if (!chosen.ok || chosen.chosenId !== keyId) {
    const message = chosen.ok ? 'That AI key is not available to you.' : chosen.message
    throw new ValidationError([{ field: 'keyId', message, code: 'custom' }], message)
  }
}

/** The project's Settings picks the AI key triage runs on. Platform side only. */
export async function chooseAiKey(
  user: Express.AuthenticatedUser,
  projectId: string,
  keyId: string,
): Promise<void> {
  const access = await projectAccess(user, projectId)
  if (!access) throw new NotFoundError('Project')
  requirePlatform(access, 'choose the triage AI key')
  await useKey(user.id, keyId)
}

/**
 * Starts triage, on the AI key picked or else the caller's chosen one, for every report that is new,
 * changed since it was triaged, or whose AI analysis failed. A report triaged
 * successfully and not edited since is left alone.
 */
export async function startProjectTriage(
  user: Express.AuthenticatedUser,
  { projectId, keyId, fresh }: { projectId: string; keyId?: string; fresh?: boolean },
): Promise<{ started: number; left: number }> {
  const access = await projectAccess(user, projectId)
  if (!access) throw new NotFoundError('Project')
  requirePlatform(access, 'run triage')
  const userId = user.id
  if (keyId) await useKey(userId, keyId)
  await settleStaleRuns()
  // Duplicates the AI was already sure of, from before such pairs merged by themselves.
  const sure = await prisma.triageMatch.findMany({
    where: {
      projectId,
      state: 'PROPOSED',
      method: 'AI',
      kind: { in: ['LIKELY_DUPLICATE', 'EXACT_DUPLICATE'] },
      confidence: { gte: AUTO_MERGE_CONFIDENCE },
    },
    distinct: ['bugId'],
    select: { bugId: true },
  })
  for (const { bugId } of sure) {
    const joined = await mergeConfidentDuplicates(bugId)
    if (joined) {
      await scheduleRun(
        TriageRunKind.ANALYSE,
        { projectId, bugId, issueId: joined, requestedById: userId, payerId: userId },
        { settle: false },
      )
    }
  }
  // Fresh takes every report that is not running, the triaged and unchanged ones too.
  const eligible = (await bugStates(projectId)).filter((b) =>
    fresh
      ? b.state !== 'running'
      : b.state === 'none' || b.state === 'changed' || b.state === 'failed',
  )
  const batch = eligible.slice(0, TRIAGE_BATCH)
  const issues = new Set<string>()
  for (const b of batch) {
    const target = { projectId, bugId: b.bugId, requestedById: userId }
    if (!b.issueId) {
      await scheduleRun(TriageRunKind.INGEST, target, { settle: false })
    } else if (!issues.has(b.issueId)) {
      issues.add(b.issueId)
      await scheduleRun(
        TriageRunKind.ANALYSE,
        { ...target, issueId: b.issueId, payerId: userId, fresh },
        { settle: false },
      )
    }
  }
  return { started: batch.length, left: eligible.length - batch.length }
}
