import { beforeAll, describe, expect, it } from 'vitest'
import { prisma } from '../../../src/lib/prisma.js'
import { triageScope } from '../../../src/lib/access/scopes.js'
import { resetDatabase, seedWorld, type World } from '../../helpers/fixtures.js'
import { Client } from '../../helpers/client.js'
import { makeIssue, makeManagerOfA } from '../../helpers/triage-fixtures.js'

/**
 * Triage access: project isolation and role boundaries.
 *
 * Proves: only the project's own side reads triage (another organisation's
 * customer and every tester get 404 from every route, never a hint the issue
 * exists); a read-only sub-admin reads but cannot decide (403); customers make
 * status decisions but not severity, priority, verify or merge; the project
 * manager can; runs never expose usage or cost; the list scope agrees with
 * the per-row check.
 */

let world: World
let issueA: { issueId: string; bug: { id: string } }
let issueB: { issueId: string; bug: { id: string } }
let managerEmail: string

beforeAll(async () => {
  await resetDatabase()
  world = await seedWorld()
  issueA = await makeIssue(world)
  issueB = await makeIssue(world, { project: 'B' })
  managerEmail = (await makeManagerOfA(world)).email
})

describe('project isolation', () => {
  it('the project side lists and opens its own issues', async () => {
    for (const email of [
      'admin@test.local',
      'customer-a@test.local',
      'customer-a2@test.local',
      managerEmail,
    ]) {
      const c = await Client.signIn(email)
      const list = await c.get(`/v1/triage/issues?projectId=${world.projectA.id}`)
      expect(list.status, email).toBe(200)
      expect(list.body.data.map((r: { id: string }) => r.id)).toEqual([issueA.issueId])
      expect(list.body.data[0].reference).toMatch(/^TRI-\d{4}-\d{5}$/)
      const one = await c.get(`/v1/triage/issues/${issueA.issueId}`)
      expect(one.status, email).toBe(200)
      expect(one.body.data.reports.map((r: { bugId: string }) => r.bugId)).toEqual([issueA.bug.id])
    }
  })

  it("another organisation's customer gets 404 on every route", async () => {
    const c = await Client.signIn('customer-b@test.local')
    expect((await c.get(`/v1/triage/issues?projectId=${world.projectA.id}`)).status).toBe(404)
    expect((await c.get(`/v1/triage/issues/${issueA.issueId}`)).status).toBe(404)
    expect((await c.get(`/v1/triage/bugs/${issueA.bug.id}`)).status).toBe(404)
    expect(
      (await c.post(`/v1/triage/issues/${issueA.issueId}/decisions`, { action: 'CONFIRM' })).status,
    ).toBe(404)
    expect((await c.post(`/v1/triage/issues/${issueA.issueId}/analyse`, {})).status).toBe(404)
    // Their own project still works, and shows only their issue.
    const own = await c.get(`/v1/triage/issues?projectId=${world.projectB.id}`)
    expect(own.status).toBe(200)
    expect(own.body.data.map((r: { id: string }) => r.id)).toEqual([issueB.issueId])
  })

  it("a manager of project A cannot reach project B's issues", async () => {
    const c = await Client.signIn(managerEmail)
    expect((await c.get(`/v1/triage/issues/${issueB.issueId}`)).status).toBe(404)
    expect((await c.get(`/v1/triage/issues?projectId=${world.projectB.id}`)).status).toBe(404)
  })
})

describe('testers get no triage at all', () => {
  it('even the reporter of the bug, active on the project, gets 404 everywhere', async () => {
    for (const email of [
      'tester-active@test.local',
      'tester-invited@test.local',
      'tester-other@test.local',
    ]) {
      const c = await Client.signIn(email)
      expect((await c.get(`/v1/triage/issues?projectId=${world.projectA.id}`)).status, email).toBe(
        404,
      )
      expect((await c.get(`/v1/triage/issues/${issueA.issueId}`)).status, email).toBe(404)
      expect((await c.get(`/v1/triage/bugs/${issueA.bug.id}`)).status, email).toBe(404)
      expect(
        (await c.post(`/v1/triage/issues/${issueA.issueId}/decisions`, { action: 'CONFIRM' }))
          .status,
        email,
      ).toBe(404)
      expect((await c.post(`/v1/triage/issues/${issueA.issueId}/analyse`, {})).status, email).toBe(
        404,
      )
    }
    // The bug page itself still answers the reporter: existing bug APIs are unchanged.
    const reporter = await Client.signIn('tester-active@test.local')
    const bug = await reporter.get(`/v1/bugs/${issueA.bug.id}`)
    expect(bug.status).toBe(200)
    expect(JSON.stringify(bug.body)).not.toMatch(/TRI-\d{4}-/)
  })
})

describe('a tester who is also in the customer organisation', () => {
  it('still gets 404: the tester role never reaches triage', async () => {
    // Active on project A as a tester AND a member of project A's organisation.
    const tester = await prisma.user.findUniqueOrThrow({
      where: { email: 'tester-active@test.local' },
    })
    await prisma.organisationMember.create({
      data: {
        organisationId: world.orgA.id,
        userId: tester.id,
        orgRole: 'MEMBER',
        joinedAt: new Date(),
      },
    })
    try {
      const c = await Client.signIn(tester.email)
      expect((await c.get(`/v1/triage/issues/${issueA.issueId}`)).status).toBe(404)
      expect((await c.get(`/v1/triage/issues?projectId=${world.projectA.id}`)).status).toBe(404)
      expect(
        (await c.post(`/v1/triage/issues/${issueA.issueId}/decisions`, { action: 'CONFIRM' }))
          .status,
      ).toBe(404)
    } finally {
      await prisma.organisationMember.deleteMany({
        where: { organisationId: world.orgA.id, userId: tester.id },
      })
    }
  })
})

describe('role boundaries for decisions', () => {
  it('a sub-admin with read permissions only reads; deciding is 403', async () => {
    const c = await Client.signIn('sub-limited@test.local')
    expect((await c.get(`/v1/triage/issues/${issueA.issueId}`)).status).toBe(200)
    const res = await c.post(`/v1/triage/issues/${issueA.issueId}/decisions`, { action: 'CONFIRM' })
    expect(res.status).toBe(403)
    expect(res.body.error.code).toBe('FORBIDDEN')
  })

  it('a customer may not set severity, priority, verify or merge — 403 with a sentence', async () => {
    const other = await makeIssue(world)
    const c = await Client.signIn('customer-a@test.local')
    for (const body of [
      { action: 'SET_SEVERITY', severity: 'CRITICAL' },
      { action: 'SET_PRIORITY', priority: 'P0' },
      { action: 'VERIFY' },
      { action: 'MERGE_ISSUE', intoIssueId: other.issueId },
    ]) {
      const res = await c.post(`/v1/triage/issues/${issueA.issueId}/decisions`, body)
      expect(res.status, body.action).toBe(403)
      expect(res.body.error.message).toMatch(/administrator or the project manager/)
    }
    const issue = await prisma.triageIssue.findUniqueOrThrow({ where: { id: issueA.issueId } })
    expect(issue.severity).toBeNull()
    expect(issue.priority).toBeNull()
  })

  it('a customer confirms; the project manager sets severity and priority', async () => {
    const issue = await makeIssue(world)
    const customer = await Client.signIn('customer-a2@test.local')
    const confirmed = await customer.post(`/v1/triage/issues/${issue.issueId}/decisions`, {
      action: 'CONFIRM',
    })
    expect(confirmed.status).toBe(200)
    expect(confirmed.body.data.issue.status).toBe('CONFIRMED')
    expect(confirmed.body.data.can).toEqual({ manage: true, platform: false })

    const manager = await Client.signIn(managerEmail)
    const sev = await manager.post(`/v1/triage/issues/${issue.issueId}/decisions`, {
      action: 'SET_SEVERITY',
      severity: 'HIGH',
    })
    expect(sev.status).toBe(200)
    expect(sev.body.data.issue.severity).toBe('HIGH')
    expect(sev.body.data.can).toEqual({ manage: true, platform: true })
    const pri = await manager.post(`/v1/triage/issues/${issue.issueId}/decisions`, {
      action: 'SET_PRIORITY',
      priority: 'P1',
    })
    expect(pri.body.data.issue.priority).toBe('P1')
  })
})

describe('analysis runs', () => {
  it('starting analysis records who asked and whose key pays; no usage or cost fields', async () => {
    const customer = await Client.signIn('customer-a@test.local')
    expect((await customer.post(`/v1/triage/issues/${issueA.issueId}/analyse`)).status).toBe(403)
    const c = await Client.signIn(world.admin.email)
    const res = await c.post(`/v1/triage/issues/${issueA.issueId}/analyse`)
    expect(res.status).toBe(202)
    const run = res.body.data
    expect(run).toMatchObject({
      kind: 'ANALYSE',
      issueId: issueA.issueId,
      requestedById: c.userId,
      payerId: c.userId,
    })
    const fetched = await c.get(`/v1/triage/runs/${run.id}`)
    expect(fetched.status).toBe(200)
    expect(Object.keys(fetched.body.data).join(',')).not.toMatch(/usage|cost|token/i)
    const outsider = await Client.signIn('customer-b@test.local')
    expect((await outsider.get(`/v1/triage/runs/${run.id}`)).status).toBe(404)
  })
})

describe('list scope agrees with the per-row check', () => {
  it('triageScope gives testers nothing and customers only their organisation', async () => {
    const asUser = async (email: string) => {
      const u = await prisma.user.findUniqueOrThrow({
        where: { email },
        select: {
          id: true,
          role: true,
          permissions: { select: { permission: { select: { code: true } } } },
        },
      })
      return {
        id: u.id,
        role: u.role,
        permissions: u.permissions.map((p) => p.permission.code),
      }
    }
    const visible = async (email: string) =>
      (
        await prisma.project.findMany({
          where: triageScope(await asUser(email)),
          select: { id: true },
        })
      )
        .map((p) => p.id)
        .sort()
    expect(await visible('tester-active@test.local')).toEqual([])
    expect(await visible('customer-a@test.local')).toEqual([world.projectA.id])
    expect(await visible('customer-b@test.local')).toEqual([world.projectB.id])
    expect(await visible('admin@test.local')).toEqual([world.projectA.id, world.projectB.id].sort())
  })
})
