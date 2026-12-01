import { beforeAll, describe, expect, it } from 'vitest'
import { Role, UserStatus } from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { hashPassword } from '../../src/lib/password.js'
import { attachReport, withProjectLock } from '../../src/modules/triage/triage.service.js'
import { PASSWORD, resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'
import { Client } from '../helpers/client.js'
import {
  makeBug,
  makeIssue,
  makeManagerOfA,
  makeRecommendation,
} from '../helpers/triage-fixtures.js'

/**
 * Phase 2 detail + the owner's customer rule (2026-11-28).
 *
 * Proves: customers read triage (history and prioritisation included) and make
 * only the status decisions CONFIRM / NOT_A_BUG / MARK_FIXED / SEND_RETEST /
 * REOPEN; every other decision is 403 with a sentence for them and works for
 * an admin, a sub-admin with bug.triage and the project manager. A PM's
 * priority override records the engine's recommendation the PM saw, computed
 * on the server; the engine never writes the issue's own values.
 */

let world: World
let pmEmail: string
let triagerEmail: string

const decide = (c: Client, issueId: string, body: object) =>
  c.post(`/v1/triage/issues/${issueId}/decisions`, body)

/** A sub-admin holding bug.read + bug.triage only (not scoped to assigned projects). */
async function makeTriager(): Promise<string> {
  const user = await prisma.user.create({
    data: {
      email: `triager-${Date.now()}@test.local`,
      role: Role.SUB_ADMIN,
      status: UserStatus.ACTIVE,
      emailVerifiedAt: new Date(),
      firstName: 'Triager',
      passwordHash: await hashPassword(PASSWORD),
    },
  })
  const perms = await prisma.permission.findMany({
    where: { code: { in: ['bug.read', 'bug.triage'] } },
  })
  expect(perms).toHaveLength(2)
  await prisma.userPermission.createMany({
    data: perms.map((p) => ({ userId: user.id, permissionId: p.id })),
  })
  return user.email
}

/** An issue with two reports and a PROPOSED match between the second and a third, outside report. */
async function makeCase() {
  const one = await makeIssue(world)
  const second = await makeBug(world)
  await withProjectLock(world.projectA.id, (tx) =>
    attachReport(tx, second.id, one.issueId, { source: 'SYSTEM' }),
  )
  const outside = await makeBug(world)
  const newer = await makeBug(world)
  const match = await prisma.triageMatch.create({
    data: {
      projectId: world.projectA.id,
      bugId: newer.id,
      candidateBugId: one.bug.id,
      kind: 'LIKELY_DUPLICATE',
      method: 'SYSTEM',
      confidence: 70,
      signals: [],
      explanation: 'Same endpoint',
    },
  })
  const rec = await makeRecommendation(one.issueId, world.projectA.id, 'ROOT_CAUSE', {
    hypothesis: 'Token expiry',
  })
  return {
    issueId: one.issueId,
    first: one.bug.id,
    second: second.id,
    outside: outside.id,
    matchId: match.id,
    recId: rec.id,
  }
}

type Case = Awaited<ReturnType<typeof makeCase>>

/** Every decision a customer may NOT make, with a body valid for `c`. */
const RESTRICTED: Record<string, (c: Case) => object> = {
  EDIT: () => ({ action: 'EDIT', title: 'Renamed' }),
  LINK_REPORT: (c) => ({ action: 'LINK_REPORT', bugId: c.outside }),
  SEPARATE_REPORT: (c) => ({
    action: 'SEPARATE_REPORT',
    bugId: c.second,
    note: 'Different screen',
  }),
  ASSIGN: () => ({ action: 'ASSIGN', assigneeId: world.customerAMember.id }),
  REQUEST_INFO: () => ({ action: 'REQUEST_INFO', note: 'Which browser?' }),
  ACCEPT_MATCH: (c) => ({ action: 'ACCEPT_MATCH', matchId: c.matchId }),
  REJECT_MATCH: (c) => ({ action: 'REJECT_MATCH', matchId: c.matchId }),
  ACCEPT_RECOMMENDATION: (c) => ({ action: 'ACCEPT_RECOMMENDATION', recommendationId: c.recId }),
  REJECT_RECOMMENDATION: (c) => ({ action: 'REJECT_RECOMMENDATION', recommendationId: c.recId }),
}

beforeAll(async () => {
  await resetDatabase()
  world = await seedWorld()
  pmEmail = (await makeManagerOfA(world)).email
  triagerEmail = await makeTriager()
})

describe('customers read triage and make only status decisions', () => {
  it.each(['customer-a@test.local', 'customer-a2@test.local'])(
    '%s gets 403 with a sentence on every non-status decision, and nothing changes',
    async (email) => {
      const c = await Client.signIn(email)
      const k = await makeCase()
      const before = await prisma.triageDecision.count({ where: { issueId: k.issueId } })
      for (const [action, body] of Object.entries(RESTRICTED)) {
        const res = await decide(c, k.issueId, body(k))
        expect(res.status, action).toBe(403)
        expect(res.body.error.code, action).toBe('FORBIDDEN')
        expect(res.body.error.message, action).toMatch(
          /^Only an administrator or the project manager can .+\.$/,
        )
      }
      expect(await prisma.triageDecision.count({ where: { issueId: k.issueId } })).toBe(before)
      const issue = await prisma.triageIssue.findUniqueOrThrow({ where: { id: k.issueId } })
      expect(issue).toMatchObject({
        title: expect.not.stringMatching(/Renamed/),
        assigneeId: null,
        rootCause: null,
        status: 'NEW',
      })
      expect((await prisma.triageMatch.findUniqueOrThrow({ where: { id: k.matchId } })).state).toBe(
        'PROPOSED',
      )
      expect(
        (await prisma.triageRecommendation.findUniqueOrThrow({ where: { id: k.recId } })).state,
      ).toBe('PROPOSED')
      expect(await prisma.triageIssueReport.count({ where: { issueId: k.issueId } })).toBe(2)
      expect(await prisma.bugComment.count({ where: { bugId: { in: [k.first, k.second] } } })).toBe(
        0,
      )
    },
  )

  it('a customer keeps the status moves: confirm, fixed, retest, reopen, not a bug; but cannot run the AI', async () => {
    const c = await Client.signIn('customer-a@test.local')
    const k = await makeCase()
    for (const [action, status] of [
      ['CONFIRM', 'CONFIRMED'],
      ['MARK_FIXED', 'FIXED'],
      ['SEND_RETEST', 'RETESTING'],
      ['REOPEN', 'REOPENED'],
    ] as const) {
      const res = await decide(c, k.issueId, { action })
      expect(res.status, action).toBe(200)
      expect(res.body.data.issue.status, action).toBe(status)
    }
    const other = await makeIssue(world)
    const nab = await decide(c, other.issueId, { action: 'NOT_A_BUG', note: 'Works as designed' })
    expect(nab.status).toBe(200)
    expect(nab.body.data.issue.status).toBe('NOT_A_BUG')
    expect((await c.post(`/v1/triage/issues/${k.issueId}/analyse`, {})).status).toBe(403)
  })

  it.each([
    ['admin', () => 'admin@test.local'],
    ['sub-admin with bug.triage', () => triagerEmail],
    ['project manager', () => pmEmail],
  ])('the %s may make every one of those decisions', async (_who, email) => {
    const c = await Client.signIn(email())
    for (const [action, body] of Object.entries(RESTRICTED)) {
      const k = await makeCase() // fresh state per action
      const res = await decide(c, k.issueId, body(k))
      expect(res.status, `${action}: ${JSON.stringify(res.body.error ?? '')}`).toBe(200)
    }
  })

  it('a sub-admin without bug.triage still only reads (403 on a status move too)', async () => {
    const c = await Client.signIn('sub-limited@test.local')
    const k = await makeCase()
    expect((await c.get(`/v1/triage/issues/${k.issueId}`)).status).toBe(200)
    expect((await decide(c, k.issueId, { action: 'CONFIRM' })).status).toBe(403)
  })
})

describe('Phase 2 detail', () => {
  it('customers see impact, history, assessment, plan and group read-only; testers and USERs get 404', async () => {
    const k = await makeCase()
    const customer = await Client.signIn('customer-a2@test.local')
    const res = await customer.get(`/v1/triage/issues/${k.issueId}`)
    expect(res.status).toBe(200)
    for (const key of ['impact', 'history', 'assessment', 'plan', 'group'])
      expect(res.body.data, key).toHaveProperty(key)
    expect(res.body.data.assessment).toMatchObject({
      recommended: {
        severity: expect.any(String),
        priority: expect.any(String),
        score: expect.any(Number),
      },
      confidence: { value: expect.any(Number) },
      effective: { source: 'engine' },
    })
    expect(res.body.data.can).toEqual({ manage: true, platform: false })

    const user = await prisma.user.create({
      data: {
        email: `plain-user-${Date.now()}@test.local`,
        role: Role.USER,
        status: UserStatus.ACTIVE,
        emailVerifiedAt: new Date(),
        passwordHash: await hashPassword(PASSWORD),
      },
    })
    for (const email of ['tester-active@test.local', 'tester-invited@test.local', user.email]) {
      const c = await Client.signIn(email)
      expect((await c.get(`/v1/triage/issues/${k.issueId}`)).status, email).toBe(404)
    }
  })

  it('a PM override is human, records the server-side recommendation, and later data never changes the issue', async () => {
    const pm = await Client.signIn(pmEmail)
    const k = await makeCase()
    const seen = (await pm.get(`/v1/triage/issues/${k.issueId}`)).body.data.assessment
    // A client-sent "recommended" is ignored: the server computes it.
    const res = await decide(pm, k.issueId, {
      action: 'SET_PRIORITY',
      priority: 'P1',
      recommended: { severity: 'LOW', priority: 'P3', score: -1, factorCodes: ['FORGED'] },
    })
    expect(res.status).toBe(200)
    expect(res.body.data.issue.priority).toBe('P1')
    expect(res.body.data.assessment.effective).toMatchObject({ priority: 'P1', source: 'human' })
    const d = await prisma.triageDecision.findFirstOrThrow({
      where: { issueId: k.issueId, action: 'SET_PRIORITY' },
    })
    expect(d.toValue).toEqual({
      priority: 'P1',
      recommended: {
        severity: seen.recommended.severity,
        priority: seen.recommended.priority,
        score: seen.recommended.score,
        factorCodes: seen.factors.map((f: { code: string }) => f.code),
      },
    })

    // New data afterwards: another report joins. The issue's priority stays the PM's.
    const extra = await makeBug(world)
    await withProjectLock(world.projectA.id, (tx) =>
      attachReport(tx, extra.id, k.issueId, { source: 'SYSTEM' }),
    )
    const after = (await pm.get(`/v1/triage/issues/${k.issueId}`)).body.data
    expect(after.issue.priority).toBe('P1')
    expect(after.assessment.effective).toMatchObject({ priority: 'P1', source: 'human' })

    const customer = await Client.signIn('customer-a@test.local')
    expect(
      (await decide(customer, k.issueId, { action: 'SET_PRIORITY', priority: 'P0' })).status,
    ).toBe(403)
  })

  it('without AI every data block is still there: no roles and no AI factor lines', async () => {
    const pm = await Client.signIn(pmEmail)
    const { issueId } = await makeIssue(world)
    await prisma.triageRun.create({
      data: {
        projectId: world.projectA.id,
        kind: 'ANALYSE',
        issueId,
        status: 'BLOCKED',
        message: 'No AI key for the project manager.',
      },
    })
    const d = (await pm.get(`/v1/triage/issues/${issueId}`)).body.data
    expect(d.impact).toBeTruthy()
    expect(d.history).toBeTruthy()
    expect(d.plan).toBeTruthy()
    expect(d.impact.roles).toEqual([])
    expect(d.assessment.factors.filter((f: { source: string }) => f.source === 'ai')).toEqual([])
    expect(d.plan.investigate.filter((i: { source: string }) => i.source === 'ai')).toEqual([])
    expect(d.runs[0]).toMatchObject({
      status: 'BLOCKED',
      message: 'No AI key for the project manager.',
    })
  })

  it('the plan lists attachment metadata and tracks a request for information until the reporter answers', async () => {
    const pm = await Client.signIn(pmEmail)
    const { issueId, bug } = await makeIssue(world)
    const file = await prisma.fileObject.create({
      data: {
        scope: 'BUG_ATTACHMENT',
        storageKey: `test/${issueId}.png`,
        driver: 'local',
        originalName: 'checkout.png',
        mimeType: 'image/png',
        sizeBytes: 2048,
        uploadedById: world.testerActive.id,
        isComplete: true,
      },
    })
    const att = await prisma.bugAttachment.create({ data: { bugId: bug.id, fileId: file.id } })

    const asked = await decide(pm, issueId, {
      action: 'REQUEST_INFO',
      note: 'Which browser was it?',
    })
    expect(asked.status).toBe(200)
    const plan = asked.body.data.plan
    expect(plan.evidence).toContainEqual({
      ref: { type: 'attachment', id: att.id },
      label: `checkout.png (image/png, 2 KB) on ${bug.reference}`,
    })
    expect(plan.requestInfo).toMatchObject({ answered: false })
    // The request comment (by the PM) is not an answer; the reporter's reply is.
    const reporter = await Client.signIn('tester-active@test.local')
    expect((await reporter.post(`/v1/bugs/${bug.id}/comments`, { body: 'Safari 17' })).status).toBe(
      201,
    )
    const later = (await pm.get(`/v1/triage/issues/${issueId}`)).body.data.plan
    expect(later.requestInfo).toMatchObject({ answered: true })
    expect(later.retest.steps).toEqual([{ type: 'bug', id: bug.id, field: 'stepsToReproduce' }])
  })
})
