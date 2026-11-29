import { beforeAll, describe, expect, it } from 'vitest'
import { Role, UserStatus } from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { hashPassword } from '../../src/lib/password.js'
import { PASSWORD, resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'
import { Client } from '../helpers/client.js'
import { makeIssue, makeManagerOfA, makeRecommendation } from '../helpers/triage-fixtures.js'

/**
 * GET /v1/triage/insights and the Phase 2 list: who may read them, project
 * isolation (identical signatures in two projects never meet), the counts,
 * and that sort=fixOrder lists open issues only, in the insights' rank order.
 */

let world: World
let pmEmail: string
const issues: Record<string, { issueId: string; bug: { id: string } }> = {}
let issueB: { issueId: string; bug: { id: string } }

async function profile(bugId: string, projectId: string, signature: string) {
  await prisma.triageReportProfile.create({
    data: {
      bugId,
      projectId,
      version: 1,
      contentHash: `h-${bugId}`,
      errorSignature: signature,
      urls: ['/checkout'],
      endpoints: ['POST /api/pay'],
      stackFrames: ['pay.ts:10'],
      components: ['Payments'],
      environment: {
        browser: 'Safari',
        browserVersion: null,
        os: 'iOS',
        osVersion: null,
        device: null,
        appVersion: null,
        network: null,
      },
      evidence: [],
      missingInfo: [],
    },
  })
}

beforeAll(async () => {
  await resetDatabase()
  world = await seedWorld()
  pmEmail = (await makeManagerOfA(world)).email
  for (const name of ['new', 'reopened', 'fixed', 'review']) issues[name] = await makeIssue(world)
  issueB = await makeIssue(world, { project: 'B' })
  for (const i of Object.values(issues))
    await profile(i.bug.id, world.projectA.id, 'TypeError:same')
  await profile(issueB.bug.id, world.projectB.id, 'TypeError:same')

  await prisma.triageIssue.update({
    where: { id: issues.reopened!.issueId },
    data: { status: 'REOPENED' },
  })
  await prisma.triageRecurrence.create({
    data: {
      projectId: world.projectA.id,
      issueId: issues.reopened!.issueId,
      bugId: issues.reopened!.bug.id,
      kind: 'RECURRED_AFTER_FIX',
      previousStatus: 'VERIFIED',
    },
  })
  await prisma.triageIssue.update({
    where: { id: issues.fixed!.issueId },
    data: { status: 'FIXED' },
  })
  await makeRecommendation(issues.review!.issueId, world.projectA.id, 'SUMMARY', {
    text: 'waiting for a person',
  })
  // A proposed recommendation on project B never counts for A.
  await makeRecommendation(issueB.issueId, world.projectB.id, 'SUMMARY', { text: 'B' })
})

describe('who reads insights', () => {
  it('admin, the PM and the customer read it; another customer, testers, a USER and a scoped sub-admin get 404', async () => {
    for (const email of [
      'admin@test.local',
      pmEmail,
      'customer-a@test.local',
      'customer-a2@test.local',
    ]) {
      const c = await Client.signIn(email)
      const res = await c.get(`/v1/triage/insights?projectId=${world.projectA.id}`)
      expect(res.status, email).toBe(200)
      expect(Object.keys(res.body.data).sort()).toEqual(['counts', 'fixOrder', 'groups', 'history'])
    }
    const user = await prisma.user.create({
      data: {
        email: `user-${Date.now()}@test.local`,
        role: Role.USER,
        status: UserStatus.ACTIVE,
        emailVerifiedAt: new Date(),
        passwordHash: await hashPassword(PASSWORD),
      },
    })
    // sub-full holds project.scope_to_assigned and is assigned to no project.
    for (const email of [
      'customer-b@test.local',
      'tester-active@test.local',
      'tester-invited@test.local',
      'tester-other@test.local',
      'tester-none@test.local',
      'sub-full@test.local',
      user.email,
    ]) {
      const c = await Client.signIn(email)
      const res = await c.get(`/v1/triage/insights?projectId=${world.projectA.id}`)
      expect(res.status, email).toBe(404)
      expect(JSON.stringify(res.body)).not.toContain(issues.new!.issueId)
    }
  })

  it('a past tester of the project (assignment completed) still gets 404 on insights and detail', async () => {
    const c = await Client.signIn('tester-active@test.local')
    const { count } = await prisma.projectAssignment.updateMany({
      where: { projectId: world.projectA.id, testerId: world.testerActive.id },
      data: { status: 'COMPLETED', completedAt: new Date() },
    })
    expect(count).toBeGreaterThan(0)
    expect((await c.get(`/v1/triage/insights?projectId=${world.projectA.id}`)).status).toBe(404)
    expect((await c.get(`/v1/triage/issues/${issues.new!.issueId}`)).status).toBe(404)
  })

  it('a bad project id is 422', async () => {
    const c = await Client.signIn('admin@test.local')
    expect((await c.get('/v1/triage/insights?projectId=nope')).status).toBe(422)
  })
})

describe('isolation and counts', () => {
  it('identical signatures in two projects never meet: no B id in any A insight, list or detail', async () => {
    const c = await Client.signIn('admin@test.local')
    const ins = await c.get(`/v1/triage/insights?projectId=${world.projectA.id}`)
    const list = await c.get(`/v1/triage/issues?projectId=${world.projectA.id}&sort=fixOrder`)
    const detail = await c.get(`/v1/triage/issues/${issues.new!.issueId}`)
    for (const body of [ins.body, list.body, detail.body]) {
      const text = JSON.stringify(body)
      expect(text).not.toContain(issueB.issueId)
      expect(text).not.toContain(issueB.bug.id)
    }
  })

  it('counts open, reopened, recurred-after-fix and needs-review for this project only', async () => {
    const c = await Client.signIn(pmEmail)
    const res = await c.get(`/v1/triage/insights?projectId=${world.projectA.id}`)
    // Open = NEW, NEEDS_INFO, CONFIRMED, IN_PROGRESS, REOPENED: new, reopened, review (fixed waits for verification).
    // The Phase 3 counts (total, newReports, ...) are pinned in triage-p3-api.test.ts.
    const { open, reopened, recurredAfterFix, needsReview } = res.body.data.counts
    expect({ open, reopened, recurredAfterFix, needsReview }).toEqual({
      open: 3,
      reopened: 1,
      recurredAfterFix: 1,
      needsReview: 1,
    })
  })
})

describe('the Phase 2 list', () => {
  it('rows carry areas, reporter and duplicate counts, recurrences and the recommendation; fixRank only with fixOrder', async () => {
    const c = await Client.signIn('customer-a@test.local')
    const res = await c.get(`/v1/triage/issues?projectId=${world.projectA.id}`)
    expect(res.status).toBe(200)
    const reopened = res.body.data.find((r: { id: string }) => r.id === issues.reopened!.issueId)
    expect(reopened).toMatchObject({
      areas: ['Payments'],
      reporterCount: 1,
      duplicateCount: 0,
      recurrenceCount: 1,
      recommended: {
        severity: expect.any(String),
        priority: expect.any(String),
        score: expect.any(Number),
        confidence: expect.any(Number),
      },
      fixRank: null,
    })
  })

  it('sort=fixOrder lists open issues only, in the insights rank order, with their rank', async () => {
    const c = await Client.signIn(pmEmail)
    const ins = (await c.get(`/v1/triage/insights?projectId=${world.projectA.id}`)).body.data
    const res = await c.get(
      `/v1/triage/issues?projectId=${world.projectA.id}&sort=fixOrder&limit=100`,
    )
    expect(res.status).toBe(200)
    const rows: { id: string; status: string; fixRank: number }[] = res.body.data
    expect(rows.map((r) => r.id)).toEqual(ins.fixOrder.map((e: { issueId: string }) => e.issueId))
    expect(rows.map((r) => r.fixRank)).toEqual(ins.fixOrder.map((e: { rank: number }) => e.rank))
    expect(rows.some((r) => r.id === issues.fixed!.issueId)).toBe(false)
    expect(res.body.meta.total).toBe(rows.length)
  })
})
