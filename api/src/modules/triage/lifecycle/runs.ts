import { createHash } from 'node:crypto'
import {
  TriageMatchKind,
  TriageRunKind,
  TriageRunStatus,
  type Prisma,
  type TriageRun,
} from '@prisma/client'
import { prisma } from '../../../lib/prisma.js'
import { logger } from '../../../lib/logger.js'
import { normaliseReport, buildAnalysisInput } from '../ingest/index.js'
import {
  placeReport,
  findCandidates,
  classifyWithAi,
  mergeConfidentDuplicates,
  recordMatches,
} from '../match/index.js'
import { getTriageAi, storeRecommendations } from '../ai/index.js'
import { notifyRunFinished } from '../notify/index.js'

/**
 * The triage job model. There is no queue: a `TriageRun` row is the job, and
 * it runs detached in this (single) API process right after it is written.
 *
 * - One run per target at a time. A second request while one is RUNNING waits
 *   as QUEUED and is started when the first finishes; a second request while
 *   one is still QUEUED returns that row (it will read the latest data anyway).
 * - Settle on next touch: every `scheduleRun` first fails runs a restart
 *   interrupted (RUNNING with no activity for 10 min) and starts QUEUED rows
 *   nobody started (none RUNNING for their target). An interrupted run is
 *   retried once.
 * - Every detached call catches. An unhandled rejection shuts the API down.
 */

const STALE_MS = 10 * 60_000
export const INTERRUPTED = 'Interrupted by a restart.'
export const DUPLICATE_CHECK_FAILED =
  'The analysis was saved, but the AI duplicate check could not finish.'
const INTERNAL_FAILURE =
  'Triage could not finish because of an internal error. Triage the report again.'
export const UNCHANGED = 'Nothing has changed since the last analysis, so it was not run again.'
export const NOTHING_CITED =
  "The AI's answer did not quote the reports, so nothing was saved. Try again."
const NO_PAYER =
  'There is no one whose AI key this analysis can run on, so only the automatic checks ran.'
/** The AI refusals that mean "no usable key / AI off", not a failure. */
const BLOCKING_REASONS = new Set(['AI_OFF', 'NO_KEY', 'KEY_UNUSABLE'])
/** Top non-exact candidates the model is asked to compare. */
const AI_COMPARE_LIMIT = 5

/**
 * `requestedById` is who started it; `payerId` is whose AI key pays (the same
 * person). Never a server key.
 */
interface Target {
  projectId: string
  bugId?: string
  issueId?: string
  requestedById?: string
  payerId?: string
  /** Read the issue again even when nothing in it changed since the last analysis. */
  fresh?: boolean
}

/**
 * Runs asked to be fresh, by id. shortcut: kept in this process only, so a run a restart cut off and re-queued reads as usual
 * (and may say "unchanged"); fine for a button pressed by hand, upgrade to a column if fresh runs must survive restarts.
 */
const freshRuns = new Set<string>()

function payerOf(t: Target): string | null {
  return t.payerId ?? t.requestedById ?? null
}

/** One run per issue (ANALYSE) or report (INGEST), whoever pays: two analyses of one issue would race on its recommendations. */
function targetWhere(kind: TriageRunKind, t: Target): Prisma.TriageRunWhereInput {
  return kind === TriageRunKind.ANALYSE
    ? { kind, issueId: t.issueId ?? null }
    : { kind, bugId: t.bugId ?? null }
}

function lockKey(kind: TriageRunKind, t: { bugId?: string | null; issueId?: string | null }) {
  return `triage-run:${kind}:${kind === TriageRunKind.ANALYSE ? t.issueId : t.bugId}`
}

/** At most this many at once, so "Triage all" stays under the AI route's per-person limit. */
const CONCURRENT = 2
let active = 0
const waiting: string[] = []

/** Starts a run without waiting (or queues it behind the others); never rejects. */
export function startDetached(runId: string): void {
  if (!waiting.includes(runId)) waiting.push(runId)
  pump()
}

function pump(): void {
  while (active < CONCURRENT && waiting.length) {
    const runId = waiting.shift()!
    active++
    void executeRun(runId)
      .catch((err: unknown) => {
        logger.error({ err, runId }, 'Triage run crashed outside its own error handling')
      })
      .finally(() => {
        active--
        pump()
      })
  }
}

/**
 * Settle on next touch: a RUNNING row with no activity (`updatedAt`, moved by
 * every step) for ten minutes was cut off by a restart (one PM2 worker,
 * nothing else can be running it). Fail it, and retry it once. A QUEUED row
 * that old with nothing RUNNING for its target was never started; start it.
 * One that waits behind a live run is left alone: that run starts it.
 */
export async function settleStaleRuns(now = new Date()): Promise<void> {
  const cutoff = new Date(now.getTime() - STALE_MS)
  const stale = await prisma.triageRun.findMany({
    where: { status: TriageRunStatus.RUNNING, updatedAt: { lt: cutoff } },
    take: 50,
  })
  for (const run of stale) {
    const settled = await prisma.triageRun.updateMany({
      where: { id: run.id, status: TriageRunStatus.RUNNING },
      data: { status: TriageRunStatus.FAILED, message: INTERRUPTED, finishedAt: now },
    })
    if (settled.count === 0) continue
    const interruptedBefore = await prisma.triageRun.count({
      where: {
        ...targetWhere(run.kind, toTarget(run)),
        status: TriageRunStatus.FAILED,
        message: INTERRUPTED,
      },
    })
    if (interruptedBefore <= 1) await scheduleRun(run.kind, toTarget(run), { settle: false })
  }

  const unstarted = await prisma.triageRun.findMany({
    where: { status: TriageRunStatus.QUEUED, createdAt: { lt: cutoff } },
    take: 50,
  })
  for (const run of unstarted) {
    const live = await prisma.triageRun.count({
      where: { ...targetWhere(run.kind, toTarget(run)), status: TriageRunStatus.RUNNING },
    })
    if (live === 0) startDetached(run.id)
  }
}

function toTarget(run: TriageRun): Target {
  return {
    projectId: run.projectId,
    ...(run.bugId ? { bugId: run.bugId } : {}),
    ...(run.issueId ? { issueId: run.issueId } : {}),
    ...(run.requestedById ? { requestedById: run.requestedById } : {}),
    ...(run.payerId ? { payerId: run.payerId } : {}),
  }
}

/**
 * Records a run and starts it detached. Returns the row (QUEUED, or the
 * already-queued row for the same target).
 */
export async function scheduleRun(
  kind: TriageRunKind,
  t: Target,
  opts: { settle?: boolean } = {},
): Promise<TriageRun> {
  if (opts.settle !== false) await settleStaleRuns()

  const { run, start } = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey(kind, t)}))`
    const where = targetWhere(kind, t)
    const queued = await tx.triageRun.findFirst({
      where: { ...where, status: TriageRunStatus.QUEUED },
      orderBy: { createdAt: 'asc' },
    })
    if (queued) return { run: queued, start: false }
    const running = await tx.triageRun.count({
      where: { ...where, status: TriageRunStatus.RUNNING },
    })
    const created = await tx.triageRun.create({
      data: {
        projectId: t.projectId,
        kind,
        bugId: t.bugId ?? null,
        issueId: t.issueId ?? null,
        requestedById: t.requestedById ?? null,
        payerId: kind === TriageRunKind.ANALYSE ? payerOf(t) : null,
        status: TriageRunStatus.QUEUED,
      },
    })
    return { run: created, start: running === 0 }
  })

  if (t.fresh) freshRuns.add(run.id)
  if (start) startDetached(run.id)
  return run
}

/** Records activity on a RUNNING row (the restart check reads `updatedAt`). */
async function touch(runId: string) {
  await prisma.triageRun.update({ where: { id: runId }, data: { updatedAt: new Date() } })
}

async function finish(
  runId: string,
  status: TriageRunStatus,
  data: {
    message?: string | null
    model?: string
    promptVersion?: string
    inputHash?: string
  } = {},
) {
  await prisma.triageRun.update({
    where: { id: runId },
    data: { status, finishedAt: new Date(), ...data },
  })
}

/**
 * Runs one job to its end state. Never rejects for a pipeline error: the run
 * is marked FAILED with a plain sentence (the detail goes to the log only).
 */
export async function executeRun(runId: string): Promise<void> {
  const claimed = await prisma.triageRun.updateMany({
    where: { id: runId, status: TriageRunStatus.QUEUED },
    data: { status: TriageRunStatus.RUNNING, startedAt: new Date() },
  })
  if (claimed.count === 0) return // another caller started it
  const run = await prisma.triageRun.findUniqueOrThrow({ where: { id: runId } })

  try {
    if (run.kind === TriageRunKind.INGEST) await runIngest(run)
    else {
      await runAnalyse(run)
      notifyRunFinished(run.id) // events 1, 2, 3 (detached, never throws)
    }
  } catch (err) {
    logger.error({ err, runId, kind: run.kind }, 'Triage run failed')
    await finish(runId, TriageRunStatus.FAILED, { message: INTERNAL_FAILURE }).catch((e: unknown) =>
      logger.error({ err: e, runId }, 'Could not record a failed triage run'),
    )
  } finally {
    await startNextQueued(run).catch((err: unknown) =>
      logger.error({ err, runId }, 'Could not start the next queued triage run'),
    )
  }
}

async function startNextQueued(run: TriageRun) {
  const next = await prisma.triageRun.findFirst({
    where: { ...targetWhere(run.kind, toTarget(run)), status: TriageRunStatus.QUEUED },
    orderBy: { createdAt: 'asc' },
    select: { id: true },
  })
  if (next) startDetached(next.id)
}

/** INGEST: deterministic only. Normalise, place into an issue, then queue the analysis. */
async function runIngest(run: TriageRun) {
  if (!run.bugId) throw new Error('INGEST run without a bug')
  await normaliseReport(run.bugId)
  const placed = await placeReport(run.bugId)
  await prisma.triageRun.update({ where: { id: run.id }, data: { issueId: placed.issueId } })

  // The analysis is queued before this run ends, so "no open run" means settled.
  await scheduleRun(
    TriageRunKind.ANALYSE,
    {
      projectId: run.projectId,
      bugId: run.bugId,
      issueId: placed.issueId,
      ...(run.requestedById
        ? { requestedById: run.requestedById, payerId: run.requestedById }
        : {}),
    },
    { settle: false },
  )
  await finish(run.id, TriageRunStatus.DONE)
  notifyRunFinished(run.id, placed) // events 1, 2, 7 (detached, never throws)
}

/** ANALYSE: AI on the requester's key (via AI Studio), then AI duplicate checks. */
async function runAnalyse(run: TriageRun) {
  if (!run.issueId) throw new Error('ANALYSE run without an issue')
  const payerId = run.payerId
  if (!payerId) return finish(run.id, TriageRunStatus.BLOCKED, { message: NO_PAYER })

  const members = await prisma.triageIssueReport.findMany({
    where: { issueId: run.issueId, bug: { deletedAt: null } },
    select: { bugId: true, bug: { select: { createdAt: true } } },
  })
  for (const m of members) await normaliseReport(m.bugId)
  // The report this run is about, else the issue's newest one.
  const subject =
    run.bugId ??
    members.sort((a, b) => b.bug.createdAt.getTime() - a.bug.createdAt.getTime())[0]?.bugId
  // The rules again: an edited report may now match others, and ingest saw only its first version. Saved as proposals; nothing attaches here.
  const ruled = subject ? await findCandidates(subject) : []
  if (subject) await recordMatches(subject, ruled, run.id)
  await touch(run.id)

  const input = await buildAnalysisInput(run.issueId)
  const inputHash = createHash('sha256').update(JSON.stringify(input)).digest('hex')
  const same = await prisma.triageRun.findFirst({
    where: {
      kind: TriageRunKind.ANALYSE,
      issueId: run.issueId,
      status: TriageRunStatus.DONE,
      inputHash,
      id: { not: run.id },
    },
    select: { id: true },
  })
  const fresh = freshRuns.delete(run.id)
  if (same && !fresh) return finish(run.id, TriageRunStatus.DONE, { message: UNCHANGED, inputHash })

  const ai = getTriageAi()
  const result = await ai.analyse(input, { userId: payerId })
  if (!result.ok) {
    const status = BLOCKING_REASONS.has(result.reason)
      ? TriageRunStatus.BLOCKED
      : TriageRunStatus.FAILED
    return finish(run.id, status, { message: result.message, inputHash })
  }
  const meta = { model: result.model, promptVersion: result.promptVersion }
  // No inputHash: the next run must ask again, not say "unchanged".
  if ((await storeRecommendations(run.id, input, result.output, meta)) === 0)
    return finish(run.id, TriageRunStatus.FAILED, { ...meta, message: NOTHING_CITED })
  await touch(run.id)

  let message: string | null = null
  if (subject) {
    try {
      const candidates = ruled
        .filter((c) => c.kind !== TriageMatchKind.EXACT_DUPLICATE)
        .slice(0, AI_COMPARE_LIMIT)
      {
        const verdicts = await classifyWithAi(subject, candidates, ai, payerId)
        await recordMatches(subject, verdicts, run.id)
      }
      // Reports the AI is sure are the same defect become one issue, which is then read again with both reports in it.
      const joined = await mergeConfidentDuplicates(subject)
      if (joined) {
        await scheduleRun(
          TriageRunKind.ANALYSE,
          { projectId: run.projectId, bugId: subject, issueId: joined, payerId },
          { settle: false },
        )
      }
    } catch (err) {
      logger.error({ err, runId: run.id }, 'Triage AI duplicate check failed')
      message = DUPLICATE_CHECK_FAILED
    }
  }
  await finish(run.id, TriageRunStatus.DONE, { ...meta, inputHash, message })
}
