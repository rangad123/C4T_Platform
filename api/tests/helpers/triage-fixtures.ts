import { BugSeverity, BugStatus, Role, UserStatus } from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { hashPassword } from '../../src/lib/password.js'
import { createIssueForReport, withProjectLock } from '../../src/modules/triage/triage.service.js'
import { PASSWORD, type World } from './fixtures.js'

let counter = 0

/** A bug on project A (or B) reported by the given tester. Distinct createdAt per call. */
export async function makeBug(
  world: World,
  opts: { project?: 'A' | 'B'; title?: string; status?: BugStatus; createdAt?: Date } = {},
) {
  counter += 1
  const onB = opts.project === 'B'
  return prisma.bug.create({
    data: {
      reference: `BUG-TG-${String(counter).padStart(5, '0')}-${Date.now() % 100000}`,
      projectId: onB ? world.projectB.id : world.projectA.id,
      buildId: onB ? world.projectB.buildId : world.projectA.buildId,
      reportedById: onB ? world.testerOther.id : world.testerActive.id,
      title: opts.title ?? `Report ${counter}`,
      description: `Description ${counter}`,
      stepsToReproduce: '1. Open the page 2. Click pay',
      severity: BugSeverity.MEDIUM,
      status: opts.status ?? BugStatus.NEW,
      createdAt: opts.createdAt ?? new Date(Date.now() - 1_000_000 + counter * 1000),
    },
    select: {
      id: true,
      projectId: true,
      reference: true,
      title: true,
      description: true,
      createdAt: true,
    },
  })
}

/** An issue holding one fresh report, created the way the pipeline does it. */
export async function makeIssue(world: World, opts: { project?: 'A' | 'B' } = {}) {
  const bug = await makeBug(world, opts)
  const { issueId } = await withProjectLock(bug.projectId, (tx) =>
    createIssueForReport(tx, bug.id, { source: 'SYSTEM' }),
  )
  return { issueId, bug }
}

/** A Sub-Admin with NO permissions who is the assigned manager of project A. */
export async function makeManagerOfA(world: World) {
  const manager = await prisma.user.create({
    data: {
      email: `manager-a-${Date.now()}@test.local`,
      role: Role.SUB_ADMIN,
      status: UserStatus.ACTIVE,
      emailVerifiedAt: new Date(),
      firstName: 'ManagerA',
      passwordHash: await hashPassword(PASSWORD),
    },
    select: { id: true, email: true },
  })
  await prisma.managerAssignment.create({
    data: { managerId: manager.id, projectId: world.projectA.id },
  })
  return manager
}

/** A run + one PROPOSED recommendation on an issue, as BT3 would store it. */
export async function makeRecommendation(
  issueId: string,
  projectId: string,
  kind: 'SEVERITY' | 'PRIORITY' | 'ROOT_CAUSE' | 'SUMMARY' | 'CLASSIFICATION',
  value: Record<string, unknown>,
) {
  const run = await prisma.triageRun.create({
    data: {
      projectId,
      kind: 'ANALYSE',
      issueId,
      status: 'DONE',
      model: 'fake/model',
      promptVersion: 'triage-analyse/1',
    },
  })
  return prisma.triageRecommendation.create({
    data: {
      projectId,
      issueId,
      runId: run.id,
      kind,
      value: value as never,
      rationale: 'Because the evidence says so.',
      evidence: [{ type: 'bug', id: 'x', field: 'actualResult' }],
      confidence: 70,
      source: 'AI',
      model: 'fake/model',
      promptVersion: 'triage-analyse/1',
    },
  })
}
