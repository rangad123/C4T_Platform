import { beforeAll, describe, expect, it, vi } from 'vitest'
import type * as Priority from '../../../src/modules/triage/priority/index.js'
import type * as Impact from '../../../src/modules/triage/impact/index.js'
import type { FixOrderEntry, PriorityAssessment } from '../../../src/modules/triage/triage.types.js'

/**
 * Wiring of sort=fixOrder and the insights fix order (P2D read model) against
 * a known ranking. The engine is replaced here so the order is known without
 * P2C; P2C's own tests prove the ranking itself.
 */

const ranking: { fixOrder: FixOrderEntry[] } = { fixOrder: [] }

vi.mock('../../../src/modules/triage/priority/index.js', async (orig) => {
  const real = await orig<typeof Priority>()
  const assessment = (score: number): PriorityAssessment => ({
    recommended: { severity: 'HIGH', priority: 'P1', score },
    confidence: { value: 61, reasons: [], confirmed: false },
    factors: [],
    severityReasons: [],
    category: null,
    effective: { severity: 'HIGH', priority: 'P1', source: 'engine' },
  })
  return {
    ...real,
    assessPriority: () => assessment(42),
    assessIssues: (_projectId: string, ids?: string[]) =>
      Promise.resolve({
        assessments: new Map(
          (ids ?? ranking.fixOrder.map((e) => e.issueId)).map((i) => [
            i,
            assessment(ranking.fixOrder.find((e) => e.issueId === i)?.score ?? 42),
          ]),
        ),
        fixOrder: ranking.fixOrder,
        groups: [],
      }),
  }
})

// Impact with one test case and one execution, so the read model's testcase.read filter has something to hide.
vi.mock('../../../src/modules/triage/impact/index.js', async (orig) => {
  const real = await orig<typeof Impact>()
  return {
    ...real,
    loadImpact: async (issueId: string) => ({
      ...(await real.loadImpact(issueId)),
      workflows: [
        {
          value: 'Checkout scenario',
          basis: 'testCase',
          count: 1,
          sources: [{ type: 'testCase', id: 'tc1' }],
        },
      ],
      testCases: [{ id: 'tc1', title: 'Pay by card', feature: 'Checkout', relation: 'linked' }],
      executions: [
        {
          id: 'tr1',
          testCaseId: 'tc1',
          result: 'FAIL',
          browsers: 'Safari',
          devices: null,
          reviewStatus: 'APPROVED',
          createdAt: new Date(),
          linked: true,
        },
      ],
    }),
  }
})

const { prisma } = await import('../../../src/lib/prisma.js')
const { resetDatabase, seedWorld } = await import('../../helpers/fixtures.js')
const { Client } = await import('../../helpers/client.js')
const { makeIssue, makeManagerOfA } = await import('../../helpers/triage-fixtures.js')
const { hashPassword } = await import('../../../src/lib/password.js')
const { PASSWORD } = await import('../../helpers/fixtures.js')
let pmEmail = ''

let projectId = ''
const ids: string[] = []

beforeAll(async () => {
  await resetDatabase()
  const world = await seedWorld()
  projectId = world.projectA.id
  pmEmail = (await makeManagerOfA(world)).email
  for (let i = 0; i < 4; i++) ids.push((await makeIssue(world)).issueId)
  await prisma.triageIssue.update({ where: { id: ids[1]! }, data: { title: 'Checkout crash' } })
  // Ranked out of creation order on purpose.
  ranking.fixOrder = [ids[2]!, ids[0]!, ids[3]!, ids[1]!].map((issueId, n) => ({
    issueId,
    rank: n + 1,
    priority: 'P1',
    score: 90 - n,
    groupKey: null,
  }))
})

describe('sort=fixOrder', () => {
  it('follows the engine rank, pages over it, and sets fixRank and the recommendation', async () => {
    const c = await Client.signIn('customer-a@test.local')
    const first = await c.get(
      `/v1/triage/issues?projectId=${projectId}&sort=fixOrder&limit=2&page=1`,
    )
    const second = await c.get(
      `/v1/triage/issues?projectId=${projectId}&sort=fixOrder&limit=2&page=2`,
    )
    expect(first.body.data.map((r: { id: string }) => r.id)).toEqual([ids[2], ids[0]])
    expect(second.body.data.map((r: { id: string }) => r.id)).toEqual([ids[3], ids[1]])
    expect(first.body.data.map((r: { fixRank: number }) => r.fixRank)).toEqual([1, 2])
    expect(first.body.data[0].recommended).toEqual({
      severity: 'HIGH',
      priority: 'P1',
      score: 90,
      confidence: 61,
    })
    expect(first.body.meta).toMatchObject({ total: 4, page: 1, hasNext: true })
  })

  it('still applies the list filters', async () => {
    const c = await Client.signIn('admin@test.local')
    const res = await c.get(`/v1/triage/issues?projectId=${projectId}&sort=fixOrder&q=checkout`)
    expect(res.body.data.map((r: { id: string; fixRank: number }) => [r.id, r.fixRank])).toEqual([
      [ids[1], 4],
    ])
    expect(res.body.meta.total).toBe(1)
  })

  it('insights returns the same order, capped at 50', async () => {
    const c = await Client.signIn('admin@test.local')
    const res = await c.get(`/v1/triage/insights?projectId=${projectId}`)
    expect(res.body.data.fixOrder.map((e: { issueId: string }) => e.issueId)).toEqual(
      ranking.fixOrder.map((e) => e.issueId),
    )
  })
})

describe('test-case data in the detail needs testcase.read', () => {
  it('a sub-admin with bug.read but no project.read sees impact and plan without test cases or executions', async () => {
    const user = await prisma.user.create({
      data: {
        email: `bugreader-${Date.now()}@test.local`,
        role: 'SUB_ADMIN',
        status: 'ACTIVE',
        emailVerifiedAt: new Date(),
        passwordHash: await hashPassword(PASSWORD),
      },
    })
    const perm = await prisma.permission.findUniqueOrThrow({ where: { code: 'bug.read' } })
    await prisma.userPermission.create({ data: { userId: user.id, permissionId: perm.id } })
    const narrow = (await (await Client.signIn(user.email)).get(`/v1/triage/issues/${ids[0]}`)).body
      .data
    expect(narrow.impact.testCases).toEqual([])
    expect(narrow.impact.executions).toEqual([])
    expect(narrow.impact.workflows).toEqual([])
    expect(narrow.plan.retest.testCaseIds).toEqual([])
    expect(JSON.stringify(narrow)).not.toContain('tr1')

    // Every role that may read test cases sees them.
    for (const email of ['admin@test.local', pmEmail, 'customer-a@test.local']) {
      const d = (await (await Client.signIn(email)).get(`/v1/triage/issues/${ids[0]}`)).body.data
      expect(
        d.impact.testCases.map((t: { id: string }) => t.id),
        email,
      ).toEqual(['tc1'])
      expect(
        d.impact.executions.map((x: { id: string }) => x.id),
        email,
      ).toEqual(['tr1'])
      expect(d.plan.retest.testCaseIds, email).toEqual(['tc1'])
    }
  })

  it('test-case ids inside AI evidence references are hidden from a reader without testcase.read', async () => {
    const issueId = ids[3]!
    const run = await prisma.triageRun.create({
      data: {
        projectId,
        kind: 'ANALYSE',
        issueId,
        status: 'DONE',
        model: 'fake/model',
        promptVersion: 'triage-analyse/2',
      },
    })
    const tcRef = { type: 'testCase', id: 'tc-hidden-9', quote: 'Pay by card as a guest' }
    const bugRef = { type: 'bug', id: 'bug-visible-7', field: 'actualResult' }
    await prisma.triageRecommendation.create({
      data: {
        projectId,
        issueId,
        runId: run.id,
        kind: 'IMPACT',
        value: {
          text: 'Guests cannot pay.',
          areas: ['Checkout'],
          roles: [{ role: 'guest', evidence: tcRef }],
          flags: [{ flag: 'BLOCKS_WORKFLOW', evidence: tcRef }],
        },
        rationale: 'From the case.',
        evidence: [tcRef, bugRef],
        confidence: 70,
        source: 'AI',
        model: 'fake/model',
        promptVersion: 'triage-analyse/2',
      },
    })
    const user = await prisma.user.create({
      data: {
        email: `bugreader2-${Date.now()}@test.local`,
        role: 'SUB_ADMIN',
        status: 'ACTIVE',
        emailVerifiedAt: new Date(),
        passwordHash: await hashPassword(PASSWORD),
      },
    })
    const perm = await prisma.permission.findUniqueOrThrow({ where: { code: 'bug.read' } })
    await prisma.userPermission.create({ data: { userId: user.id, permissionId: perm.id } })
    const narrow = (await (await Client.signIn(user.email)).get(`/v1/triage/issues/${issueId}`))
      .body.data
    const text = JSON.stringify(narrow)
    expect(text).not.toContain('tc-hidden-9')
    expect(text).not.toContain('Pay by card as a guest')
    // The rest of the recommendation stays.
    expect(text).toContain('bug-visible-7')
    expect(text).toContain('Guests cannot pay.')

    const full = JSON.stringify(
      (await (await Client.signIn('admin@test.local')).get(`/v1/triage/issues/${issueId}`)).body
        .data,
    )
    expect(full).toContain('tc-hidden-9')
  })
})
