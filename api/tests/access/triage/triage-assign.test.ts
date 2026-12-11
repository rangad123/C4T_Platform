import { beforeAll, describe, expect, it } from 'vitest'
import { OrgMemberRole, Role, UserStatus } from '@prisma/client'
import { prisma } from '../../../src/lib/prisma.js'
import { PERMISSIONS } from '../../../src/config/permissions.js'
import { resetDatabase, seedWorld, type World } from '../../helpers/fixtures.js'
import { Client } from '../../helpers/client.js'
import { makeIssue, makeManagerOfA } from '../../helpers/triage-fixtures.js'

/**
 * ASSIGN only accepts someone who can open the issue's project (projectAccess),
 * on top of the existing kinds (platform staff, the org's members, the project's
 * managers). A refusal is a 422 naming assigneeId, and nothing is written.
 */

let world: World
let pm: Client
let n = 0

const decide = (issueId: string, body: object) =>
  pm.post(`/v1/triage/issues/${issueId}/decisions`, body)

async function user(
  role: Role,
  permissions: string[] = [],
  status: UserStatus = UserStatus.ACTIVE,
) {
  const u = await prisma.user.create({
    data: {
      email: `assign-${++n}-${Date.now()}@test.local`,
      role,
      status,
      firstName: `Assign${n}`,
    },
    select: { id: true },
  })
  if (permissions.length) {
    const rows = await prisma.permission.findMany({
      where: { code: { in: permissions } },
      select: { id: true },
    })
    await prisma.userPermission.createMany({
      data: rows.map((p) => ({ userId: u.id, permissionId: p.id })),
    })
  }
  return u
}

async function expectRefused(assigneeId: string) {
  const { issueId } = await makeIssue(world)
  const res = await decide(issueId, { action: 'ASSIGN', assigneeId })
  expect(res.status).toBe(422)
  expect(res.body.error.message).toMatch(/cannot be assigned/)
  expect(JSON.stringify(res.body.error.details)).toContain('assigneeId')
  expect(
    (await prisma.triageIssue.findUniqueOrThrow({ where: { id: issueId } })).assigneeId,
  ).toBeNull()
  expect(await prisma.triageDecision.count({ where: { issueId, action: 'ASSIGN' } })).toBe(0)
}

beforeAll(async () => {
  await resetDatabase()
  world = await seedWorld()
  pm = await Client.signIn((await makeManagerOfA(world)).email)
})

describe('ASSIGN checks the assignee can open the project', () => {
  it('an authorised sub-admin (bug.read, not scoped) is accepted', async () => {
    const sub = await user(Role.SUB_ADMIN, [PERMISSIONS.BUG_READ])
    const { issueId } = await makeIssue(world)
    const res = await decide(issueId, { action: 'ASSIGN', assigneeId: sub.id })
    expect(res.status).toBe(200)
    expect(res.body.data.issue.assignee.id).toBe(sub.id)
  })

  it('a sub-admin scoped to other projects is refused', async () => {
    const scoped = await user(Role.SUB_ADMIN, [
      PERMISSIONS.BUG_READ,
      PERMISSIONS.PROJECT_SCOPE_TO_ASSIGNED,
    ])
    await prisma.managerAssignment.create({
      data: { managerId: scoped.id, projectId: world.projectB.id },
    })
    await expectRefused(scoped.id)
  })

  it('a scoped sub-admin who manages this project is accepted', async () => {
    const scoped = await user(Role.SUB_ADMIN, [
      PERMISSIONS.BUG_READ,
      PERMISSIONS.PROJECT_SCOPE_TO_ASSIGNED,
    ])
    await prisma.managerAssignment.create({
      data: { managerId: scoped.id, projectId: world.projectA.id },
    })
    const { issueId } = await makeIssue(world)
    expect((await decide(issueId, { action: 'ASSIGN', assigneeId: scoped.id })).status).toBe(200)
  })

  it('a sub-admin without bug.read is refused', async () => {
    await expectRefused((await user(Role.SUB_ADMIN)).id)
  })

  it("another organisation's user is refused", async () => {
    await expectRefused(world.customerB.id)
  })

  it('a removed organisation member is refused', async () => {
    const left = await user(Role.CUSTOMER)
    await prisma.organisationMember.create({
      data: {
        organisationId: world.orgA.id,
        userId: left.id,
        orgRole: OrgMemberRole.MEMBER,
        joinedAt: new Date(),
      },
    })
    const { issueId } = await makeIssue(world)
    expect((await decide(issueId, { action: 'ASSIGN', assigneeId: left.id })).status).toBe(200)
    await prisma.organisationMember.delete({
      where: { organisationId_userId: { organisationId: world.orgA.id, userId: left.id } },
    })
    await expectRefused(left.id)
  })

  it('deleted, suspended and archived accounts are refused, and so is a tester', async () => {
    const gone = await user(Role.SUB_ADMIN, [PERMISSIONS.BUG_READ])
    await prisma.user.update({ where: { id: gone.id }, data: { deletedAt: new Date() } })
    await expectRefused(gone.id)
    await expectRefused(
      (await user(Role.SUB_ADMIN, [PERMISSIONS.BUG_READ], UserStatus.SUSPENDED)).id,
    )
    await expectRefused((await user(Role.ADMIN, [], UserStatus.ARCHIVED)).id)
    await expectRefused(world.testerActive.id)
  })

  it('an org member with a non-customer account (USER) is refused and not offered', async () => {
    const plain = await user(Role.USER)
    await prisma.organisationMember.create({
      data: {
        organisationId: world.orgA.id,
        userId: plain.id,
        orgRole: OrgMemberRole.MEMBER,
        joinedAt: new Date(),
      },
    })
    await expectRefused(plain.id)
    const offered = (await pm.get(`/v1/triage/assignees?projectId=${world.projectA.id}`)).body
      .data as { id: string }[]
    expect(offered.map((p) => p.id)).not.toContain(plain.id)
    expect(offered.map((p) => p.id)).toContain(world.customerAMember.id)
  })
})

describe('no other decision sets or carries an assignee', () => {
  it('EDIT ignores an assigneeId', async () => {
    const { issueId } = await makeIssue(world)
    expect(
      (await decide(issueId, { action: 'EDIT', title: 'Renamed', assigneeId: world.customerB.id }))
        .status,
    ).toBe(200)
    expect(
      (await prisma.triageIssue.findUniqueOrThrow({ where: { id: issueId } })).assigneeId,
    ).toBeNull()
  })

  it("MERGE keeps the target's own assignee; the source's is not carried over", async () => {
    const source = await makeIssue(world)
    const target = await makeIssue(world)
    await prisma.triageIssue.update({
      where: { id: source.issueId },
      data: { assigneeId: world.customerB.id },
    })
    expect(
      (await decide(source.issueId, { action: 'MERGE_ISSUE', intoIssueId: target.issueId })).status,
    ).toBe(200)
    expect(
      (await prisma.triageIssue.findUniqueOrThrow({ where: { id: target.issueId } })).assigneeId,
    ).toBeNull()
  })

  it('SEND_RETEST refuses client-chosen recipients', async () => {
    const { issueId } = await makeIssue(world)
    await prisma.triageIssue.update({ where: { id: issueId }, data: { status: 'FIXED' } })
    const res = await decide(issueId, { action: 'SEND_RETEST', testerIds: [world.testerOther.id] })
    expect(res.status).toBe(422)
    expect((await prisma.triageIssue.findUniqueOrThrow({ where: { id: issueId } })).status).toBe(
      'FIXED',
    )
  })
})
