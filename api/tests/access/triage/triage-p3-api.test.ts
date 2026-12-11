import { beforeAll, describe, expect, it } from 'vitest'
import {
  Role,
  UserStatus,
  type BugStatus,
  type TriageIssueStatus,
  type TriagePriority,
} from '@prisma/client'
import { prisma } from '../../../src/lib/prisma.js'
import { hashPassword } from '../../../src/lib/password.js'
import {
  attachReport,
  createIssueForReport,
  withProjectLock,
} from '../../../src/modules/triage/triage.service.js'
import { PASSWORD, resetDatabase, seedWorld, type World } from '../../helpers/fixtures.js'
import { Client } from '../../helpers/client.js'
import { makeBug, makeManagerOfA } from '../../helpers/triage-fixtures.js'

/**
 * Phase 3 API additions (PHASE_3_DESIGN §2): A1 insights counts, A2
 * effective-value severity/priority filters, A3 firstReportedAt sort, A4
 * GET /v1/triage/assignees; plus the testcase.read id rule (profile ids,
 * execution refs) on the detail and on GET /triage/bugs/:bugId.
 */

let world: World
let pm: { id: string; email: string }

/** An issue on A (or B) holding `members` fresh reports, then given a status, bug status and human priority. */
async function issueWith(o: {
  members: number
  status: TriageIssueStatus
  bugStatus: BugStatus
  priority?: TriagePriority
  project?: 'A' | 'B'
  title?: string
}) {
  const bugs = []
  for (let n = 0; n < o.members; n++)
    bugs.push(await makeBug(world, { project: o.project, title: o.title, status: o.bugStatus }))
  const first = bugs[0]!
  const { issueId } = await withProjectLock(first.projectId, (tx) =>
    createIssueForReport(tx, first.id, { source: 'SYSTEM' }),
  )
  for (const b of bugs.slice(1)) {
    await withProjectLock(b.projectId, (tx) =>
      attachReport(tx, b.id, issueId, { source: 'SYSTEM' }),
    )
  }
  await prisma.triageIssue.update({
    where: { id: issueId },
    data: { status: o.status, priority: o.priority ?? null },
  })
  // The pipeline may have moved the bugs; pin the status the fixture says.
  await prisma.bug.updateMany({
    where: { id: { in: bugs.map((b) => b.id) } },
    data: { status: o.bugStatus },
  })
  return { issueId, bugs }
}

async function narrowSubAdmin(codes: string[]) {
  const user = await prisma.user.create({
    data: {
      email: `p3-narrow-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@test.local`,
      role: Role.SUB_ADMIN,
      status: UserStatus.ACTIVE,
      emailVerifiedAt: new Date(),
      firstName: 'Narrow',
      passwordHash: await hashPassword(PASSWORD),
    },
  })
  for (const code of codes) {
    const perm = await prisma.permission.findUniqueOrThrow({ where: { code } })
    await prisma.userPermission.create({ data: { userId: user.id, permissionId: perm.id } })
  }
  return user
}

beforeAll(async () => {
  await resetDatabase()
  world = await seedWorld()
  pm = await makeManagerOfA(world)
})

describe('A1: insights counts', () => {
  beforeAll(async () => {
    // Every number below is distinct, so a swapped field fails.
    await issueWith({ members: 6, status: 'NEW', bugStatus: 'NEW', priority: 'P3' })
    await issueWith({ members: 2, status: 'CONFIRMED', bugStatus: 'CONFIRMED', priority: 'P0' })
    await issueWith({ members: 1, status: 'NEW', bugStatus: 'NEW', priority: 'P1' })
    await issueWith({ members: 1, status: 'REOPENED', bugStatus: 'REOPENED', priority: 'P2' })
    await issueWith({ members: 1, status: 'FIXED', bugStatus: 'FIXED' })
    await issueWith({ members: 1, status: 'VERIFIED', bugStatus: 'VERIFIED' })
    await issueWith({ members: 1, status: 'VERIFIED', bugStatus: 'VERIFIED' })
    await issueWith({ members: 1, status: 'RETESTING', bugStatus: 'FIXED' })
    // MERGED counts nowhere, not even its NEW report.
    await issueWith({ members: 1, status: 'MERGED', bugStatus: 'NEW' })
    // Project B never counts for A.
    await issueWith({ members: 3, status: 'NEW', bugStatus: 'NEW', priority: 'P0', project: 'B' })
    // A deleted member counts nowhere.
    const del = await issueWith({ members: 2, status: 'NEW', bugStatus: 'NEW', priority: 'P0' })
    await prisma.bug.update({ where: { id: del.bugs[1]!.id }, data: { deletedAt: new Date() } })
  })

  it('total, newReports, urgent, duplicateReports and fixed are each their own number', async () => {
    const c = await Client.signIn(pm.email)
    const res = await c.get(`/v1/triage/insights?projectId=${world.projectA.id}`)
    expect(res.status).toBe(200)
    const counts = res.body.data.counts
    // 9 live non-merged issues (incl. the one with a deleted member): 6+2+1+1+1+1+1+1+1 = 15 live reports.
    expect(counts.total).toBe(9)
    // NEW reports: 6 + 1 + 1 (deleted one excluded, merged excluded).
    expect(counts.newReports).toBe(8)
    // Effective P0/P1 among open issues: CONFIRMED P0, NEW P1, the P0 with a deleted member.
    expect(counts.urgent).toBe(3)
    expect(counts.duplicateReports).toBe(15 - 9)
    expect(counts.fixed).toBe(4)
    // The Phase 2 counts are unchanged.
    expect(counts.open).toBe(5)
    expect(counts.reopened).toBe(1)
  })

  it("duplicateReports equals the sum of the list rows' duplicateCount", async () => {
    const c = await Client.signIn('admin@test.local')
    const ins = (await c.get(`/v1/triage/insights?projectId=${world.projectA.id}`)).body.data
    const statuses =
      'NEW,NEEDS_INFO,CONFIRMED,IN_PROGRESS,FIXED,RETESTING,VERIFIED,REOPENED,NOT_A_BUG'
    const list = (
      await c.get(`/v1/triage/issues?projectId=${world.projectA.id}&status=${statuses}&limit=100`)
    ).body
    expect(list.meta.total).toBe(ins.counts.total)
    const sum = list.data.reduce(
      (n: number, r: { duplicateCount: number }) => n + r.duplicateCount,
      0,
    )
    expect(ins.counts.duplicateReports).toBe(sum)
  })
})

describe('A2: severity and priority filter the effective value', () => {
  let engine: string
  let humanSame: string
  let humanOther: string
  let x: { priority: TriagePriority; severity: string }

  beforeAll(async () => {
    // Same report facts, so the engine recommends the same values for all three.
    engine = (
      await issueWith({ members: 1, status: 'NEW', bugStatus: 'NEW', title: 'A2-filter engine' })
    ).issueId
    humanSame = (
      await issueWith({ members: 1, status: 'NEW', bugStatus: 'NEW', title: 'A2-filter same' })
    ).issueId
    humanOther = (
      await issueWith({ members: 1, status: 'NEW', bugStatus: 'NEW', title: 'A2-filter other' })
    ).issueId
    const c = await Client.signIn('admin@test.local')
    const rows = (await c.get(`/v1/triage/issues?projectId=${world.projectA.id}&q=A2-filter`)).body
      .data
    const r = rows.find((row: { id: string }) => row.id === engine)
    x = { priority: r.recommended.priority, severity: r.recommended.severity }
    const otherPriority = (['P0', 'P1', 'P2', 'P3'] as const).find((p) => p !== x.priority)!
    const otherSeverity = (['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'] as const).find(
      (s) => s !== x.severity,
    )!
    await prisma.triageIssue.update({
      where: { id: humanSame },
      data: { priority: x.priority, severity: x.severity as never },
    })
    await prisma.triageIssue.update({
      where: { id: humanOther },
      data: { priority: otherPriority, severity: otherSeverity },
    })
  })

  const ids = (body: { data: { id: string }[] }) => body.data.map((r) => r.id).sort()

  it('priority: the human value and the engine value both match; a human value elsewhere hides the engine one', async () => {
    const c = await Client.signIn(pm.email)
    for (const sort of ['', '&sort=fixOrder', '&sort=firstReportedAt']) {
      const res = await c.get(
        `/v1/triage/issues?projectId=${world.projectA.id}&q=A2-filter&priority=${x.priority}${sort}`,
      )
      expect(res.status).toBe(200)
      expect(ids(res.body), sort).toEqual([engine, humanSame].sort())
      expect(res.body.meta.total).toBe(2)
    }
  })

  it('severity works the same way, and paging counts the filtered rows', async () => {
    const c = await Client.signIn(pm.email)
    const res = await c.get(
      `/v1/triage/issues?projectId=${world.projectA.id}&q=A2-filter&severity=${x.severity}`,
    )
    expect(ids(res.body)).toEqual([engine, humanSame].sort())
    const page1 = (
      await c.get(
        `/v1/triage/issues?projectId=${world.projectA.id}&q=A2-filter&severity=${x.severity}&limit=1`,
      )
    ).body
    const page2 = (
      await c.get(
        `/v1/triage/issues?projectId=${world.projectA.id}&q=A2-filter&severity=${x.severity}&limit=1&page=2`,
      )
    ).body
    expect(page1.meta.total).toBe(2)
    expect(page1.data).toHaveLength(1)
    expect([...ids(page1), ...ids(page2)].sort()).toEqual([engine, humanSame].sort())
  })

  it('the other human value is found by its own value only', async () => {
    const c = await Client.signIn(pm.email)
    const other = (await prisma.triageIssue.findUniqueOrThrow({ where: { id: humanOther } }))
      .priority!
    const res = await c.get(
      `/v1/triage/issues?projectId=${world.projectA.id}&q=A2-filter&priority=${other}`,
    )
    expect(ids(res.body)).toEqual([humanOther])
  })

  it('priority takes a comma list: both values match, and a bad value is refused', async () => {
    const c = await Client.signIn(pm.email)
    const other = (await prisma.triageIssue.findUniqueOrThrow({ where: { id: humanOther } }))
      .priority!
    const res = await c.get(
      `/v1/triage/issues?projectId=${world.projectA.id}&q=A2-filter&priority=${x.priority},${other}`,
    )
    expect(ids(res.body)).toEqual([engine, humanSame, humanOther].sort())
    const bad = await c.get(
      `/v1/triage/issues?projectId=${world.projectA.id}&q=A2-filter&priority=${x.priority},P9`,
    )
    expect(bad.status).toBe(422)
  })
})

describe('A3: sort by first reported', () => {
  const made: string[] = []
  beforeAll(async () => {
    // Created in this order; first reported in another (an older report linked later).
    for (const year of [2021, 2022, 2020]) {
      const { issueId } = await issueWith({
        members: 1,
        status: 'NEW',
        bugStatus: 'NEW',
        title: 'A3-sort',
      })
      await prisma.triageIssue.update({
        where: { id: issueId },
        data: { firstReportedAt: new Date(`${year}-01-01`) },
      })
      made.push(issueId)
    }
  })

  it('orders by firstReportedAt, not createdAt', async () => {
    const c = await Client.signIn('admin@test.local')
    const asc = (
      await c.get(
        `/v1/triage/issues?projectId=${world.projectA.id}&q=A3-sort&sort=firstReportedAt&order=asc`,
      )
    ).body.data
    expect(asc.map((r: { id: string }) => r.id)).toEqual([made[2], made[0], made[1]])
    const desc = (
      await c.get(
        `/v1/triage/issues?projectId=${world.projectA.id}&q=A3-sort&sort=firstReportedAt&order=desc`,
      )
    ).body.data
    expect(desc.map((r: { id: string }) => r.id)).toEqual([made[1], made[0], made[2]])
    const created = (
      await c.get(
        `/v1/triage/issues?projectId=${world.projectA.id}&q=A3-sort&sort=createdAt&order=asc`,
      )
    ).body.data
    expect(created.map((r: { id: string }) => r.id)).toEqual(made)
  })
})

describe('A4: GET /v1/triage/assignees', () => {
  let managerB: { id: string; email: string }
  let issueId: string

  beforeAll(async () => {
    managerB = await narrowSubAdmin([])
    await prisma.managerAssignment.create({
      data: { managerId: managerB.id, projectId: world.projectB.id },
    })
    issueId = (await issueWith({ members: 1, status: 'NEW', bugStatus: 'NEW', title: 'A4-assign' }))
      .issueId
  })

  const url = (projectId: string) => `/v1/triage/assignees?projectId=${projectId}`

  it('admin: themself, the project manager and the organisation members; no one from the other project; no emails', async () => {
    const c = await Client.signIn('admin@test.local')
    const res = await c.get(url(world.projectA.id))
    expect(res.status).toBe(200)
    const byId = new Map(res.body.data.map((a: { id: string; kind: string }) => [a.id, a.kind]))
    expect(byId.get(world.admin.id)).toBe('you')
    expect(byId.get(pm.id)).toBe('manager')
    expect(byId.get(world.customerA.id)).toBe('customer')
    expect(byId.get(world.customerAMember.id)).toBe('customer')
    expect(byId.has(world.customerB.id)).toBe(false)
    expect(byId.has(managerB.id)).toBe(false)
    expect(byId.has(world.testerActive.id)).toBe(false)
    expect(res.body.data).toHaveLength(byId.size)
    expect(JSON.stringify(res.body)).not.toContain('@test.local')
    for (const a of res.body.data) expect(Object.keys(a).sort()).toEqual(['id', 'kind', 'name'])
  })

  it('the PM gets the same people with themself as "you", once', async () => {
    const c = await Client.signIn(pm.email)
    const res = await c.get(url(world.projectA.id))
    expect(res.status).toBe(200)
    const mine = res.body.data.filter((a: { id: string }) => a.id === pm.id)
    expect(mine).toEqual([{ id: pm.id, name: 'ManagerA', kind: 'you' }])
    const ids = res.body.data.map((a: { id: string }) => a.id)
    expect(ids).toContain(world.customerA.id)
    expect(ids).not.toContain(world.admin.id)
  })

  it("project B lists B's people only", async () => {
    const c = await Client.signIn('admin@test.local')
    const ids = (await c.get(url(world.projectB.id))).body.data.map((a: { id: string }) => a.id)
    expect(ids).toContain(managerB.id)
    expect(ids).toContain(world.customerB.id)
    expect(ids).not.toContain(pm.id)
    expect(ids).not.toContain(world.customerA.id)
  })

  it('customers get 403 with the sentence; testers, a USER and another customer get 404', async () => {
    for (const email of ['customer-a@test.local', 'customer-a2@test.local']) {
      const res = await (await Client.signIn(email)).get(url(world.projectA.id))
      expect(res.status, email).toBe(403)
      expect(res.body.error.message).toBe(
        'Only an administrator or the project manager can assign an issue.',
      )
    }
    const user = await prisma.user.create({
      data: {
        email: `p3-user-${Date.now()}@test.local`,
        role: Role.USER,
        status: UserStatus.ACTIVE,
        emailVerifiedAt: new Date(),
        passwordHash: await hashPassword(PASSWORD),
      },
    })
    for (const email of [
      'tester-active@test.local',
      'tester-other@test.local',
      'customer-b@test.local',
      user.email,
    ]) {
      const res = await (await Client.signIn(email)).get(url(world.projectA.id))
      expect(res.status, email).toBe(404)
      expect(JSON.stringify(res.body)).not.toContain(world.customerA.id)
    }
    expect(
      (await (await Client.signIn('admin@test.local')).get('/v1/triage/assignees?projectId=nope'))
        .status,
    ).toBe(422)
  })

  it('every listed person is accepted by ASSIGN', async () => {
    const c = await Client.signIn(pm.email)
    const people = (await c.get(url(world.projectA.id))).body.data as { id: string }[]
    expect(people.length).toBeGreaterThanOrEqual(3)
    for (const p of people) {
      const res = await c.post(`/v1/triage/issues/${issueId}/decisions`, {
        action: 'ASSIGN',
        assigneeId: p.id,
      })
      expect(res.status, p.id).toBe(200)
      expect(res.body.data.issue.assignee.id).toBe(p.id)
    }
  })
})

describe('testcase.read covers ids: profile ids, execution refs and test-case match signals', () => {
  let issueId: string
  let bugId: string
  let tcId: string
  let trId: string

  beforeAll(async () => {
    const made = await issueWith({
      members: 2,
      status: 'NEW',
      bugStatus: 'NEW',
      title: 'Leak check',
    })
    issueId = made.issueId
    bugId = made.bugs[0]!.id
    const tc = await prisma.testCase.create({
      data: {
        buildId: world.projectA.buildId,
        title: 'Hidden case',
        description: 'd',
        steps: 's',
        expectedResult: 'e',
        createdById: world.admin.id,
      },
    })
    tcId = tc.id
    const tr = await prisma.testReport.create({
      data: {
        testCaseId: tc.id,
        buildId: world.projectA.buildId,
        testerId: world.testerActive.id,
        result: 'FAIL',
        browsers: 'OperaMiniLeak',
        linkedBugId: bugId,
      },
    })
    trId = tr.id
    for (const b of made.bugs) {
      await prisma.triageReportProfile.upsert({
        where: { bugId: b.id },
        update: { testCaseId: tc.id, testReportId: tr.id },
        create: {
          bugId: b.id,
          projectId: world.projectA.id,
          version: 1,
          contentHash: `h-${b.id}`,
          urls: [],
          endpoints: [],
          stackFrames: [],
          components: [],
          environment: {},
          evidence: [],
          missingInfo: [],
          testCaseId: tc.id,
          testReportId: tr.id,
        },
      })
    }
    const run = await prisma.triageRun.create({
      data: {
        projectId: world.projectA.id,
        kind: 'ANALYSE',
        issueId,
        status: 'DONE',
        model: 'fake/model',
        promptVersion: 'triage-analyse/2',
      },
    })
    await prisma.triageRecommendation.create({
      data: {
        projectId: world.projectA.id,
        issueId,
        runId: run.id,
        kind: 'SUMMARY',
        value: { text: 'Visible summary text.' },
        rationale: 'From the run.',
        evidence: [
          { type: 'testReport', id: 'tr-evidence-hidden' },
          { type: 'bug', id: 'bug-visible-ref', field: 'actualResult' },
        ],
        confidence: 60,
        source: 'AI',
        model: 'fake/model',
        promptVersion: 'triage-analyse/2',
      },
    })
    await prisma.triageMatch.create({
      data: {
        projectId: world.projectA.id,
        bugId: made.bugs[1]!.id,
        candidateBugId: bugId,
        kind: 'LIKELY_DUPLICATE',
        method: 'SYSTEM',
        confidence: 70,
        signals: [
          { signal: 'testCase', detail: tc.id },
          { signal: 'url', detail: '/checkout-visible' },
        ],
        explanation: 'Same case.',
      },
    })
  })

  it('a bug.read-only sub-admin sees none of the ids; the rest stays', async () => {
    const narrow = await narrowSubAdmin(['bug.read'])
    const c = await Client.signIn(narrow.email)
    const detail = await c.get(`/v1/triage/issues/${issueId}`)
    const bug = await c.get(`/v1/triage/bugs/${bugId}`)
    expect(detail.status).toBe(200)
    expect(bug.status).toBe(200)
    for (const text of [JSON.stringify(detail.body), JSON.stringify(bug.body)]) {
      expect(text).not.toContain(tcId)
      expect(text).not.toContain(trId)
      expect(text).not.toContain('tr-evidence-hidden')
      expect(text).not.toContain('OperaMiniLeak')
    }
    const d = detail.body.data
    expect(d.reports[0].profile.testCaseId).toBeNull()
    expect(d.reports[0].profile.testReportId).toBeNull()
    expect(bug.body.data.profile.testCaseId).toBeNull()
    expect(JSON.stringify(d)).toContain('bug-visible-ref')
    expect(JSON.stringify(d)).toContain('Visible summary text.')
    expect(JSON.stringify(d)).toContain('/checkout-visible')
  })

  it('the admin and the PM still see them', async () => {
    for (const email of ['admin@test.local', pm.email]) {
      const c = await Client.signIn(email)
      const detail = JSON.stringify((await c.get(`/v1/triage/issues/${issueId}`)).body)
      const bug = (await c.get(`/v1/triage/bugs/${bugId}`)).body.data
      expect(detail, email).toContain(tcId)
      expect(detail, email).toContain('tr-evidence-hidden')
      expect(detail, email).toContain('OperaMiniLeak')
      expect(bug.profile.testReportId, email).toBe(trId)
    }
  })
})
