import { BugSeverity, BugStatus, type TriageIssueStatus } from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import type { World } from '../helpers/fixtures.js'

/** Rows for the history tests, written directly so every date is under the test's control. */

export const DAY = 86_400_000
export const daysAgo = (n: number) => new Date(Date.now() - n * DAY)

let seq = 0

export async function wipeTriage(): Promise<void> {
  await prisma.triageDecision.deleteMany()
  await prisma.triageRecurrence.deleteMany()
  await prisma.triageRecommendation.deleteMany()
  await prisma.triageRun.deleteMany()
  await prisma.triageIssueReport.deleteMany()
  await prisma.triageMatch.deleteMany()
  await prisma.triageIssue.deleteMany()
  await prisma.triageReportProfile.deleteMany()
  await prisma.bug.deleteMany({ where: { reference: { startsWith: 'BUG-HI-' } } })
  await prisma.feature.deleteMany({ where: { name: { startsWith: 'hist ' } } })
}

export interface ReportOpts {
  project?: 'A' | 'B'
  createdAt?: Date
  feature?: string
  components?: string[]
  errorSignature?: string | null
  browser?: string | null
  os?: string | null
  device?: string | null
  duplicateOfId?: string | null
  status?: BugStatus
}

/** A bug plus the profile BT2 would have written for it. */
export async function report(world: World, o: ReportOpts = {}) {
  seq += 1
  const p = o.project === 'B' ? world.projectB : world.projectA
  const featureId = o.feature
    ? (
        await prisma.feature.upsert({
          where: { buildId_name: { buildId: p.buildId, name: o.feature } },
          create: { projectId: p.id, buildId: p.buildId, name: o.feature },
          update: {},
        })
      ).id
    : null
  const bug = await prisma.bug.create({
    data: {
      reference: `BUG-HI-${String(seq).padStart(5, '0')}-${Date.now() % 100000}`,
      projectId: p.id,
      buildId: p.buildId,
      reportedById: o.project === 'B' ? world.testerOther.id : world.testerActive.id,
      title: `History report ${seq}`,
      description: 'd',
      stepsToReproduce: '1. Open',
      severity: BugSeverity.MEDIUM,
      status: o.status ?? BugStatus.NEW,
      featureId,
      duplicateOfId: o.duplicateOfId ?? null,
      createdAt: o.createdAt ?? daysAgo(1),
    },
    select: { id: true, projectId: true },
  })
  await prisma.triageReportProfile.create({
    data: {
      bugId: bug.id,
      projectId: bug.projectId,
      version: 1,
      contentHash: `h${seq}`,
      errorSignature: o.errorSignature ?? null,
      urls: [],
      endpoints: [],
      stackFrames: [],
      components: o.components ?? [],
      environment: {
        browser: o.browser ?? null,
        browserVersion: null,
        os: o.os ?? null,
        osVersion: null,
        device: o.device ?? null,
        appVersion: null,
        network: null,
      },
      evidence: [],
      missingInfo: [],
    },
  })
  return bug
}

/** An issue holding the given reports. */
export async function issue(
  world: World,
  bugs: { id: string; projectId: string }[],
  o: { status?: TriageIssueStatus; lastReportedAt?: Date; rootCause?: string; title?: string } = {},
) {
  seq += 1
  const projectId = bugs[0]!.projectId
  const at = o.lastReportedAt ?? daysAgo(1)
  const row = await prisma.triageIssue.create({
    data: {
      reference: `TRI-HI-${seq}-${Date.now() % 100000}`,
      projectId,
      title: o.title ?? `Issue ${seq}`,
      status: o.status ?? 'NEW',
      rootCause: o.rootCause ?? null,
      firstReportedAt: at,
      lastReportedAt: at,
    },
    select: { id: true, projectId: true, reference: true },
  })
  for (const b of bugs) {
    await prisma.triageIssueReport.create({
      data: { issueId: row.id, bugId: b.id, projectId, source: 'SYSTEM' },
    })
  }
  void world
  return row
}

export async function decision(
  i: { id: string; projectId: string },
  action: Parameters<typeof prisma.triageDecision.create>[0]['data']['action'],
  o: {
    actorId?: string | null
    bugId?: string
    note?: string
    createdAt?: Date
    source?: 'HUMAN' | 'SYSTEM'
    toValue?: object
  } = {},
) {
  return prisma.triageDecision.create({
    data: {
      projectId: i.projectId,
      issueId: i.id,
      action,
      source: o.source ?? 'HUMAN',
      actorId: o.actorId ?? null,
      bugId: o.bugId ?? null,
      note: o.note ?? null,
      toValue: o.toValue ?? undefined,
      createdAt: o.createdAt ?? new Date(),
    },
  })
}

export async function bugHistory(
  bugId: string,
  by: string,
  from: BugStatus | null,
  to: BugStatus,
  createdAt: Date,
) {
  return prisma.bugStatusHistory.create({
    data: { bugId, changedById: by, fromStatus: from, toStatus: to, createdAt },
  })
}

export async function recurrence(
  i: { id: string; projectId: string },
  bugId: string,
  kind: 'REOPENED' | 'RECURRED_AFTER_FIX',
  createdAt = new Date(),
) {
  return prisma.triageRecurrence.create({
    data: {
      projectId: i.projectId,
      issueId: i.id,
      bugId,
      kind,
      previousStatus: 'FIXED',
      createdAt,
    },
  })
}

export async function acceptedRootCause(
  i: { id: string; projectId: string },
  component: string,
  by: string,
  hypothesis = 'The cache is stale.',
) {
  const run = await prisma.triageRun.create({
    data: { projectId: i.projectId, kind: 'ANALYSE', issueId: i.id, status: 'DONE' },
  })
  return prisma.triageRecommendation.create({
    data: {
      projectId: i.projectId,
      issueId: i.id,
      runId: run.id,
      kind: 'ROOT_CAUSE',
      value: { hypothesis, component },
      rationale: 'r',
      evidence: [{ type: 'bug', id: 'x' }],
      confidence: 70,
      source: 'AI',
      state: 'ACCEPTED',
      decidedById: by,
      decidedAt: new Date(),
    },
  })
}

export async function match(
  projectId: string,
  newer: string,
  older: string,
  o: {
    kind?: 'LIKELY_DUPLICATE' | 'RELATED' | 'INDEPENDENT'
    state?: 'PROPOSED' | 'REJECTED'
  } = {},
) {
  return prisma.triageMatch.create({
    data: {
      projectId,
      bugId: newer,
      candidateBugId: older,
      kind: o.kind ?? 'RELATED',
      method: 'SYSTEM',
      confidence: 60,
      signals: [],
      explanation: 'same error',
      state: o.state ?? 'PROPOSED',
    },
  })
}
