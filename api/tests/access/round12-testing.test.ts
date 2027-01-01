import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import {
  BuildStatus,
  OrgMemberRole,
  ProjectStatus,
  Role,
  TesterStatus,
  TransactionType,
} from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { attachReport, withProjectLock } from '../../src/modules/triage/triage.service.js'
import { resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'
import { makeBug, makeIssue } from '../helpers/triage-fixtures.js'
import { Client } from '../helpers/client.js'

/**
 * Round 12 owner decisions: former testers and other companies' bugs (7), the locked feature list and bug
 * questions (8), closed builds (9), reports of a fixed issue (14), hours without an active profile (15).
 */

let w: World
let admin: Client
let custA: Client
let tester: Client

beforeEach(async () => {
  await resetDatabase()
  w = await seedWorld()
  ;[admin, custA, tester] = await Promise.all([
    Client.signIn(w.admin.email),
    Client.signIn(w.customerA.email),
    Client.signIn(w.testerActive.email),
  ])
}, 60_000)

afterAll(async () => {
  await prisma.$disconnect()
})

const message = (res: { body: { error?: { message?: string } } }) => res.body.error?.message ?? ''

describe('a tester whose account was changed', () => {
  const become = async (role: Role) => {
    await prisma.user.update({ where: { id: w.testerActive.id }, data: { role } })
    return Client.signIn(w.testerActive.email)
  }

  it("can no longer open, answer or withdraw another company's bug, nor hear about it", async () => {
    expect((await tester.get(`/v1/bugs/${w.bugA.id}`)).status).toBe(200)
    for (const role of [Role.CUSTOMER, Role.USER]) {
      const former = await become(role)
      expect((await former.get(`/v1/bugs/${w.bugA.id}`)).status).toBe(404)
      const comment = { body: 'Any news on this?', isInternal: false }
      expect((await former.post(`/v1/bugs/${w.bugA.id}/comments`, comment)).status).toBe(404)
      expect((await former.delete(`/v1/bugs/${w.bugA.id}`)).status).toBe(404)
    }

    await prisma.notification.deleteMany({ where: { userId: w.testerActive.id } })
    await admin.post(`/v1/bugs/${w.bugA.id}/comments`, { body: 'Secret', isInternal: false })
    await admin.post(`/v1/bugs/${w.bugA.id}/status`, { status: 'CONFIRMED', note: 'Secret' })
    expect(await prisma.notification.count({ where: { userId: w.testerActive.id } })).toBe(0)
  })

  it('keeps the bugs on a project of their own organisation, and staff keep theirs', async () => {
    await prisma.organisationMember.create({
      data: {
        organisationId: w.orgA.id,
        userId: w.testerActive.id,
        orgRole: OrgMemberRole.MEMBER,
        joinedAt: new Date(),
      },
    })
    const member = await become(Role.CUSTOMER)
    const bug = await member.get(`/v1/bugs/${w.bugA.id}`)
    expect(bug.status).toBe(200)
    expect(bug.body.data.capabilities.canDelete).toBe(true)

    await prisma.organisationMember.deleteMany({ where: { userId: w.testerActive.id } })
    const staff = await become(Role.SUB_ADMIN)
    expect((await staff.get(`/v1/bugs/${w.bugA.id}`)).status).toBe(200)
  })

  it('still has their payout history', async () => {
    await prisma.transaction.create({
      data: {
        reference: 'TXN-R12-1',
        type: TransactionType.TESTER_EARNING,
        amountMinor: 50_000n,
        currency: 'INR',
        counterpartyId: w.testerActive.id,
        recordedById: w.admin.id,
        description: 'Accepted bug',
        occurredAt: new Date(),
      },
    })
    const former = await become(Role.CUSTOMER)
    const mine = await former.get('/v1/transactions/summary/mine')
    expect(mine.status).toBe(200)
    expect(mine.body.data.earnedTotalMinor).toBe('50000')
    const ledger = await admin.get(`/v1/transactions?counterpartyId=${w.testerActive.id}`)
    expect(ledger.body.data).toHaveLength(1)
  })
})

describe("the customer's feature list and bug questions", () => {
  const LOCKED = 'This project can no longer be edited. Contact your account manager.'
  const path = (rest: string) => `/v1/projects/${w.projectA.id}/${rest}`
  const question = (name: string) => ({ name, type: 'TEXT' })

  it('lock once the project is approved, while documents stay open and staff carry on', async () => {
    await prisma.project.update({
      where: { id: w.projectA.id },
      data: { status: ProjectStatus.SUBMITTED },
    })
    const feature = await custA.post(path('features'), { name: 'Checkout' })
    const field = await custA.post(path('custom-fields'), question('Order number'))
    expect([feature.status, field.status]).toEqual([201, 201])

    await prisma.project.update({
      where: { id: w.projectA.id },
      data: { status: ProjectStatus.APPROVED },
    })
    const refused = [
      await custA.post(path('features'), { name: 'Search' }),
      await custA.delete(path(`features/${feature.body.data.id}`)),
      await custA.post(path('custom-fields'), question('Card type')),
      await custA.delete(path(`custom-fields/${field.body.data.id}`)),
      await custA.patch(path(`builds/${w.projectA.buildId}`), { bugCustomizationEnabled: true }),
    ]
    for (const res of refused) {
      expect(res.status).toBe(403)
      expect(message(res)).toBe(LOCKED)
    }
    expect(await prisma.bugCustomField.count()).toBe(1)
    expect(await prisma.feature.count()).toBe(1)

    const document = await custA.post(path('materials'), {
      title: 'Test data',
      url: 'https://example.com/data',
    })
    expect(document.status).toBe(201)

    expect((await admin.post(path('features'), { name: 'Search' })).status).toBe(201)
    expect((await admin.post(path('custom-fields'), question('Card type'))).status).toBe(201)
    expect((await admin.delete(path(`features/${feature.body.data.id}`))).status).toBeLessThan(300)
    expect((await admin.delete(path(`custom-fields/${field.body.data.id}`))).status).toBeLessThan(
      300,
    )
  })
})

describe('a closed build', () => {
  const setStatus = (status: BuildStatus) =>
    admin.patch(`/v1/projects/${w.projectA.id}/builds/${w.projectA.buildId}`, { status })
  const file = () =>
    tester.post('/v1/bugs', {
      projectId: w.projectA.id,
      buildId: w.projectA.buildId,
      title: 'Card form is stuck',
      description: 'The card form never submits.',
      stepsToReproduce: '1. Pay with a card',
      expectedResult: 'The payment goes through',
      actualResult: 'Nothing happens',
      severity: 'HIGH',
    })
  const makeCase = async (title: string) =>
    prisma.testCase.create({
      data: {
        buildId: w.projectA.buildId,
        title,
        description: 'The card form takes a payment.',
        steps: '1. Pay with a card',
        expectedResult: 'The payment goes through',
        createdById: w.admin.id,
        assignments: { create: { testerId: w.testerActive.id } },
      },
      select: { id: true },
    })
  const report = (caseId: string) =>
    tester.post(`/v1/test-cases/${caseId}/reports`, { result: 'PASS' })
  const capabilities = async () =>
    (await tester.get(`/v1/projects/${w.projectA.id}?buildId=${w.projectA.buildId}`)).body.data
      .capabilities

  it('refuses new bugs and results until staff reopen it', async () => {
    const testCase = await makeCase('Pay with a card')
    expect((await setStatus(BuildStatus.CLOSED)).status).toBe(200)

    const bug = await file()
    expect(bug.status).toBe(409)
    expect(message(bug)).toContain('This build is closed, so it takes no new bug reports.')
    const result = await report(testCase.id)
    expect(result.status).toBe(409)
    expect(message(result)).toContain('This build is closed, so it takes no new test results.')
    expect(await capabilities()).toMatchObject({ canReportBug: false, canReportRetest: true })
    const project = await tester.get(`/v1/projects/${w.projectA.id}`)
    expect(project.body.data.builds[0].status).toBe('CLOSED')
    const mine = await tester.get('/v1/projects/my-assignments')
    expect(mine.body.data[0].build.status).toBe('CLOSED')

    await setStatus(BuildStatus.TESTED)
    expect((await file()).status).toBe(201)
    expect((await report(testCase.id)).status).toBe(201)
    expect((await capabilities()).canReportBug).toBe(true)
  })

  it('takes no new testers until staff reopen it: no invitation, acceptance or application', async () => {
    const { buildId } = w.projectA
    const project = `/v1/projects/${w.projectA.id}`
    const [invited, outsider] = await Promise.all([
      Client.signIn(w.testerInvited.email),
      Client.signIn(w.testerUnassigned.email),
    ])
    const invite = () =>
      admin.post(`${project}/assignments`, { testerIds: [w.testerOther.id], buildId })
    const answer = (response: string) => invited.post(`${project}/respond`, { buildId, response })
    const setAssignment = () =>
      admin.patch(`${project}/assignments/${w.testerInvited.id}`, { buildId, status: 'ACTIVE' })
    const apply = () => outsider.post('/v1/applications', { buildId })
    await prisma.build.update({ where: { id: buildId }, data: { acceptsApplications: true } })
    const application = await apply()
    expect(application.status).toBe(201)
    const accept = () =>
      admin.post(`/v1/applications/${application.body.data.id}/decision`, {
        decision: 'ACCEPTED',
      })

    await setStatus(BuildStatus.CLOSED)
    for (const res of [await invite(), await setAssignment(), await accept()]) {
      expect(res.status).toBe(409)
      expect(message(res)).toContain('This build is closed, so it takes no new testers.')
    }
    const refused = await answer('ACCEPTED')
    expect(refused.status).toBe(400)
    expect(message(refused)).toContain('This build is closed')
    expect((await outsider.get('/v1/open-builds')).body.data).toEqual([])

    await setStatus(BuildStatus.TESTED)
    expect((await invite()).status).toBeLessThan(300)
    expect((await accept()).status).toBeLessThan(300)
    expect((await answer('ACCEPTED')).status).toBeLessThan(300)
  })

  it('an invitation to a closed build can still be declined', async () => {
    await setStatus(BuildStatus.CLOSED)
    const invited = await Client.signIn(w.testerInvited.email)
    const res = await invited.post(`/v1/projects/${w.projectA.id}/respond`, {
      buildId: w.projectA.buildId,
      response: 'DECLINED',
    })
    expect(res.status).toBeLessThan(300)
  })

  it('lets work on a filed bug, its retest, reviews and hours go on', async () => {
    const testCase = await makeCase('Pay with a card')
    const pending = await report(testCase.id)
    const fixed = await makeBug(w, { status: 'FIXED' })
    await setStatus(BuildStatus.CLOSED)

    const edit = await tester.patch(`/v1/bugs/${w.bugA.id}`, { title: 'Checkout fails on UPI PIN' })
    expect(edit.status).toBe(200)
    const comment = { body: 'Still happens', isInternal: false }
    expect((await tester.post(`/v1/bugs/${w.bugA.id}/comments`, comment)).status).toBe(201)
    expect((await tester.post(`/v1/bugs/${fixed.id}/status`, { status: 'VERIFIED' })).status).toBe(
      200,
    )
    const review = await admin.post(`/v1/test-reports/${pending.body.data.id}/review`, {
      decision: 'APPROVED',
    })
    expect(review.status).toBe(200)
    const hours = { buildId: w.projectA.buildId, workDate: '2026-12-01', minutes: 60 }
    expect((await tester.post('/v1/timesheets', hours)).status).toBe(201)
  })

  it('takes the result of a test case the team asked to run again after a fix', async () => {
    const asked = await makeCase('Pay with a card')
    const other = await makeCase('Search for an item')
    const { issueId, bug } = await makeIssue(w)
    await prisma.testReport.create({
      data: {
        testCaseId: asked.id,
        buildId: w.projectA.buildId,
        testerId: w.testerActive.id,
        result: 'FAIL',
        linkedBugId: bug.id,
      },
    })
    for (const action of ['CONFIRM', 'MARK_FIXED', 'SEND_RETEST']) {
      expect((await admin.post(`/v1/triage/issues/${issueId}/decisions`, { action })).status).toBe(
        200,
      )
    }
    await setStatus(BuildStatus.CLOSED)

    const list = await tester.get(`/v1/test-cases?buildId=${w.projectA.buildId}`)
    const awaiting = Object.fromEntries(
      list.body.data.map((c: { id: string; awaitingRetest: boolean }) => [c.id, c.awaitingRetest]),
    )
    expect(awaiting).toEqual({ [asked.id]: true, [other.id]: false })
    expect((await report(other.id)).status).toBe(409)
    expect((await report(asked.id)).status).toBe(201)

    await admin.post(`/v1/triage/issues/${issueId}/decisions`, { action: 'VERIFY' })
    expect((await report(asked.id)).status).toBe(409)
  })
})

describe('marking a grouped issue fixed', () => {
  const decide = (issueId: string, action: string) =>
    admin.post(`/v1/triage/issues/${issueId}/decisions`, { action })
  const statuses = async (ids: string[]) => {
    const rows = await prisma.bug.findMany({ where: { id: { in: ids } } })
    return ids.map((id) => rows.find((r) => r.id === id)!.status)
  }

  it('moves its open reports to Fixed, and Verified then completes them', async () => {
    const { issueId, bug } = await makeIssue(w)
    const progress = await makeBug(w, { status: 'IN_PROGRESS' })
    const reopened = await makeBug(w, { status: 'REOPENED' })
    const settled = [
      await makeBug(w, { status: 'VERIFIED' }),
      await makeBug(w, { status: 'REJECTED' }),
      await makeBug(w, { status: 'DUPLICATE' }),
      await makeBug(w, { status: 'WONT_FIX' }),
    ].map((b) => b.id)
    const withdrawn = await makeBug(w, { status: 'CONFIRMED' })
    await decide(issueId, 'CONFIRM')
    for (const id of [progress.id, reopened.id, ...settled, withdrawn.id]) {
      await withProjectLock(w.projectA.id, (tx) =>
        attachReport(tx, id, issueId, { source: 'SYSTEM' }),
      )
    }
    await prisma.bug.update({ where: { id: withdrawn.id }, data: { deletedAt: new Date() } })
    const open = [bug.id, progress.id, reopened.id]
    const left = ['VERIFIED', 'REJECTED', 'DUPLICATE', 'WONT_FIX', 'CONFIRMED']

    expect((await decide(issueId, 'MARK_FIXED')).status).toBe(200)
    expect(await statuses(open)).toEqual(['FIXED', 'FIXED', 'FIXED'])
    expect(await statuses([...settled, withdrawn.id])).toEqual(left)
    const history = await prisma.bugStatusHistory.findFirstOrThrow({
      where: { bugId: progress.id, toStatus: 'FIXED' },
    })
    expect(history).toMatchObject({ fromStatus: 'IN_PROGRESS', changedById: w.admin.id })
    // The notices go out after the commit.
    await expect
      .poll(() =>
        prisma.notification.count({
          where: { userId: w.testerActive.id, title: `${progress.reference} is now fixed` },
        }),
      )
      .toBe(1)

    expect((await decide(issueId, 'VERIFY')).status).toBe(200)
    expect(await statuses(open)).toEqual(['VERIFIED', 'VERIFIED', 'VERIFIED'])
    expect(await statuses([...settled, withdrawn.id])).toEqual(left)
  })
})

describe('hours of a tester whose profile is not active', () => {
  it('are refused for a new day, while a logged day can still be corrected', async () => {
    const log = (workDate: string, minutes: number) =>
      tester.post('/v1/timesheets', { buildId: w.projectA.buildId, workDate, minutes })
    expect((await log('2026-12-01', 60)).status).toBe(201)
    await prisma.testerProfile.update({
      where: { userId: w.testerActive.id },
      data: { status: TesterStatus.PENDING },
    })
    const refused = await log('2026-12-02', 60)
    expect(refused.status).toBe(403)
    expect(message(refused)).toContain('Your tester profile is not active')
    expect((await log('2026-12-01', 45)).status).toBe(201)

    await prisma.testerProfile.update({
      where: { userId: w.testerActive.id },
      data: { status: TesterStatus.ACTIVE },
    })
    expect((await log('2026-12-02', 60)).status).toBe(201)
  })
})
