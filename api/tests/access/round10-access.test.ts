import { beforeAll, afterAll, describe, expect, it } from 'vitest'
import {
  AnnouncementAudience,
  AssignmentStatus,
  BugSeverity,
  BugStatus,
  FileScope,
  NotificationType,
  OrgMemberRole,
  OrganisationStatus,
  Role,
  TesterStatus,
  UserStatus,
} from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { hashPassword } from '../../src/lib/password.js'
import { PERMISSIONS } from '../../src/config/permissions.js'
import { PASSWORD, resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'
import { Client } from '../helpers/client.js'

/**
 * Round 10, access lane. Each block is one rule, asserted from both sides:
 * refused for the wrong caller, still allowed for the right one.
 */

let world: World
let admin: Client
let customerA: Client
let testerActive: Client
let seq = 0

async function makeUser(role: Role, extra: { deletedAt?: Date } = {}) {
  seq += 1
  return prisma.user.create({
    data: {
      email: `r10-${role.toLowerCase()}-${seq}@test.local`,
      passwordHash: await hashPassword(PASSWORD),
      role,
      status: UserStatus.ACTIVE,
      emailVerifiedAt: new Date(),
      firstName: 'R10',
      lastName: `User-${seq}`,
      ...extra,
    },
    select: { id: true, email: true },
  })
}

async function makeSubAdmin(codes: string[]) {
  const user = await makeUser(Role.SUB_ADMIN)
  const permissions = await prisma.permission.findMany({
    where: { code: { in: codes } },
    select: { id: true },
  })
  await prisma.userPermission.createMany({
    data: permissions.map((p) => ({ userId: user.id, permissionId: p.id })),
  })
  return { id: user.id, client: await Client.signIn(user.email) }
}

async function makeFile(uploadedById: string) {
  seq += 1
  return prisma.fileObject.create({
    data: {
      scope: FileScope.PROJECT_MATERIAL,
      storageKey: `test/round10-access/${seq}`,
      driver: 'local',
      originalName: `file-${seq}.pdf`,
      mimeType: 'application/pdf',
      sizeBytes: 10,
      uploadedById,
      isComplete: true,
    },
    select: { id: true },
  })
}

async function makeBug(reportedById: string, buildId = world.projectA.buildId) {
  seq += 1
  return prisma.bug.create({
    data: {
      reference: `BUG-R10-${seq}`,
      projectId: world.projectA.id,
      buildId,
      reportedById,
      title: `Round 10 finding ${seq}`,
      description: 'Someone else found this',
      stepsToReproduce: '1.',
      severity: BugSeverity.LOW,
      status: BugStatus.NEW,
    },
    select: { id: true },
  })
}

async function notices(userId: string) {
  return prisma.notification.findMany({ where: { userId }, select: { title: true, type: true } })
}

beforeAll(async () => {
  await resetDatabase()
  world = await seedWorld()
  admin = await Client.signIn(world.admin.email)
  customerA = await Client.signIn(world.customerA.email)
  testerActive = await Client.signIn(world.testerActive.email)
})

afterAll(async () => {
  await prisma.$disconnect()
})

// ─── Badge awards follow the rating scope ────────────────────────────────────

describe('the badge award list', () => {
  let awardA: string
  let awardB: string

  beforeAll(async () => {
    const badge = await prisma.badge.create({
      data: { slug: 'r10-eagle', name: 'Eagle eye' },
      select: { id: true },
    })
    awardA = (
      await prisma.testerBadge.create({
        data: {
          badgeId: badge.id,
          testerId: world.testerActive.id,
          awardedById: world.admin.id,
          projectId: world.projectA.id,
        },
        select: { id: true },
      })
    ).id
    awardB = (
      await prisma.testerBadge.create({
        data: {
          badgeId: badge.id,
          testerId: world.testerOther.id,
          awardedById: world.admin.id,
          projectId: world.projectB.id,
        },
        select: { id: true },
      })
    ).id
  })

  it('gives a sub-admin held to their projects only those projects', async () => {
    const scoped = await makeSubAdmin([
      PERMISSIONS.PROJECT_READ,
      PERMISSIONS.RATING_READ,
      PERMISSIONS.PROJECT_SCOPE_TO_ASSIGNED,
    ])
    await prisma.managerAssignment.create({
      data: { managerId: scoped.id, projectId: world.projectA.id },
    })
    const res = await scoped.client.get('/v1/badges/awards')
    expect(res.status).toBe(200)
    const ids = res.body.data.map((a: { id: string }) => a.id)
    expect(ids).toContain(awardA)
    expect(ids).not.toContain(awardB)
  })

  it('gives a sub-admin without rating.read only the awards they gave', async () => {
    const plain = await makeSubAdmin([PERMISSIONS.PROJECT_READ])
    const res = await plain.client.get('/v1/badges/awards')
    expect(res.status).toBe(200)
    expect(res.body.data).toEqual([])
  })

  it('still gives an admin every award', async () => {
    const res = await admin.get('/v1/badges/awards')
    const ids = res.body.data.map((a: { id: string }) => a.id)
    expect(ids).toEqual(expect.arrayContaining([awardA, awardB]))
  })
})

// ─── Automation is per build for a tester ────────────────────────────────────

describe("a tester and another build's automation", () => {
  let buildA2: string
  let fileOnA2: string

  beforeAll(async () => {
    buildA2 = (
      await prisma.build.create({
        data: { projectId: world.projectA.id, name: 'Second build' },
        select: { id: true },
      })
    ).id
    await prisma.automationModule.create({
      data: { projectId: world.projectA.id, buildId: buildA2, name: 'Secret suite' },
    })
    fileOnA2 = (await makeFile(world.customerA.id)).id
    await prisma.automationReport.create({
      data: {
        projectId: world.projectA.id,
        buildId: buildA2,
        runAt: new Date(),
        passed: 1,
        failed: 0,
        skipped: 0,
        fileId: fileOnA2,
      },
    })
  })

  it('refuses the page and the report file of a build they are not on', async () => {
    const page = await testerActive.get(
      `/v1/automation/projects/${world.projectA.id}?buildId=${buildA2}`,
    )
    expect(page.status).toBe(404)
    expect(JSON.stringify(page.body)).not.toContain('Secret suite')
    expect((await testerActive.get(`/v1/uploads/${fileOnA2}/download-url`)).status).toBe(403)
  })

  it('still gives them their own build, and the customer every build', async () => {
    const own = await testerActive.get(`/v1/automation/projects/${world.projectA.id}`)
    expect(own.status).toBe(200)
    expect(own.body.data.buildId).toBe(world.projectA.buildId)
    const customer = await customerA.get(
      `/v1/automation/projects/${world.projectA.id}?buildId=${buildA2}`,
    )
    expect(customer.status).toBe(200)
    expect(customer.body.data.modules[0].name).toBe('Secret suite')
    expect((await customerA.get(`/v1/uploads/${fileOnA2}/download-url`)).status).toBe(200)
  })

  it('opens on their own build, not the default one, when none is asked for', async () => {
    const onlyA2 = await makeUser(Role.TESTER)
    await prisma.testerProfile.create({
      data: {
        userId: onlyA2.id,
        status: TesterStatus.ACTIVE,
        verifiedAt: new Date(),
        ndaAcceptedAt: new Date(),
      },
    })
    await prisma.projectAssignment.create({
      data: {
        projectId: world.projectA.id,
        buildId: buildA2,
        testerId: onlyA2.id,
        status: AssignmentStatus.ACTIVE,
      },
    })
    const client = await Client.signIn(onlyA2.email)
    const res = await client.get(`/v1/automation/projects/${world.projectA.id}`)
    expect(res.status).toBe(200)
    expect(res.body.data.buildId).toBe(buildA2)
    expect((await client.get(`/v1/uploads/${fileOnA2}/download-url`)).status).toBe(200)
  })
})

// ─── Announcement notices reach only those who can open them ──────────────────

describe('who is told about a project announcement', () => {
  it('leaves out staff held away from the project, and testers on an archived build', async () => {
    const scopedOut = await makeSubAdmin([
      PERMISSIONS.PROJECT_READ,
      PERMISSIONS.PROJECT_SCOPE_TO_ASSIGNED,
    ])
    const noRead = await makeSubAdmin([PERMISSIONS.BUG_READ])
    const scopedManager = await makeSubAdmin([
      PERMISSIONS.PROJECT_READ,
      PERMISSIONS.PROJECT_SCOPE_TO_ASSIGNED,
    ])
    await prisma.managerAssignment.create({
      data: { managerId: scopedManager.id, projectId: world.projectA.id },
    })
    const unscoped = await makeSubAdmin([PERMISSIONS.PROJECT_READ])

    const archived = await prisma.build.create({
      data: { projectId: world.projectA.id, name: 'Gone build', deletedAt: new Date() },
      select: { id: true },
    })
    const onArchived = await makeUser(Role.TESTER)
    await prisma.projectAssignment.create({
      data: {
        projectId: world.projectA.id,
        buildId: archived.id,
        testerId: onArchived.id,
        status: AssignmentStatus.ACTIVE,
      },
    })

    const res = await admin.post('/v1/communication/announcements', {
      title: 'Project A pricing change',
      body: 'Confidential detail about project A',
      audience: AnnouncementAudience.ALL,
      projectId: world.projectA.id,
    })
    expect(res.status).toBe(201)

    const told = async (id: string) =>
      (await notices(id)).some((n) => n.type === NotificationType.ANNOUNCEMENT)
    expect(await told(scopedOut.id)).toBe(false)
    expect(await told(noRead.id)).toBe(false)
    expect(await told(onArchived.id)).toBe(false)
    // The people who can open it are still told.
    expect(await told(scopedManager.id)).toBe(true)
    expect(await told(unscoped.id)).toBe(true)
    expect(await told(world.testerActive.id)).toBe(true)
    expect(await told(world.customerA.id)).toBe(true)
    // And each of them can open it, so the notice and the read agree.
    const listed = await unscoped.client.get(`/v1/communication/announcements/${res.body.data.id}`)
    expect(listed.status).toBe(200)
    const hidden = await scopedOut.client.get(`/v1/communication/announcements/${res.body.data.id}`)
    expect(hidden.status).toBe(404)
  })
})

// ─── Bug counts on project and build reads ───────────────────────────────────

describe('bug counts a tester is given', () => {
  let featureId: string

  beforeAll(async () => {
    const other = await makeUser(Role.TESTER)
    await prisma.projectAssignment.create({
      data: {
        projectId: world.projectA.id,
        buildId: world.projectA.buildId,
        testerId: other.id,
        status: AssignmentStatus.ACTIVE,
      },
    })
    featureId = (
      await prisma.feature.create({
        data: { projectId: world.projectA.id, buildId: world.projectA.buildId, name: 'Checkout' },
        select: { id: true },
      })
    ).id
    // Project A does not let testers see each other's reports.
    const hidden = await makeBug(other.id)
    await prisma.bug.update({ where: { id: hidden.id }, data: { featureId } })
    await prisma.bug.update({ where: { id: world.bugA.id }, data: { featureId } })
  })

  it('counts only the reports their own bug list shows', async () => {
    const list = await testerActive.get('/v1/bugs?projectId=' + world.projectA.id)
    const visible = list.body.meta.total as number
    const project = await testerActive.get(`/v1/projects/${world.projectA.id}`)
    expect(project.body.data._count.bugs).toBe(visible)
    const projects = await testerActive.get('/v1/projects')
    const row = projects.body.data.find((p: { id: string }) => p.id === world.projectA.id)
    expect(row._count.bugs).toBe(visible)
    const builds = await testerActive.get(`/v1/projects/${world.projectA.id}/builds`)
    const build = builds.body.data.find((b: { id: string }) => b.id === world.projectA.buildId)
    expect(build._count.bugs).toBe(visible)
    const features = await testerActive.get(`/v1/projects/${world.projectA.id}/features`)
    const feature = features.body.data.find((f: { id: string }) => f.id === featureId)
    expect(feature._count.bugs).toBe(1)
  })

  it('still gives the customer every bug on their project', async () => {
    const all = await prisma.bug.count({ where: { projectId: world.projectA.id, deletedAt: null } })
    const project = await customerA.get(`/v1/projects/${world.projectA.id}`)
    expect(project.body.data._count.bugs).toBe(all)
    const features = await customerA.get(`/v1/projects/${world.projectA.id}/features`)
    const feature = features.body.data.find((f: { id: string }) => f.id === featureId)
    expect(feature._count.bugs).toBe(2)
  })
})

// ─── A tester cannot ask which projects another tester is on ─────────────────

describe('the project list filtered by tester', () => {
  it('finds nothing for a tester asking about another tester', async () => {
    const res = await testerActive.get(`/v1/projects?testerId=${world.testerInvited.id}`)
    expect(res.status).toBe(200)
    expect(res.body.data).toEqual([])
  })

  it('still works for their own id, and for the customer', async () => {
    const own = await testerActive.get(`/v1/projects?testerId=${world.testerActive.id}`)
    expect(own.body.data.map((p: { id: string }) => p.id)).toContain(world.projectA.id)
    const customer = await customerA.get(`/v1/projects?testerId=${world.testerInvited.id}`)
    expect(customer.body.data.map((p: { id: string }) => p.id)).toContain(world.projectA.id)
  })
})

// ─── Team and manager rows left on the wrong kind of account ─────────────────

describe('rows left on the wrong kind of account', () => {
  let staleOwner: { id: string; email: string }
  let staleManager: { id: string; email: string }

  beforeAll(async () => {
    // A tester still holding an OWNER row on org A, and a customer of org B still
    // holding a manager row on project A: both grant nothing (relations.ts).
    staleOwner = await makeUser(Role.TESTER)
    await prisma.testerProfile.create({
      data: {
        userId: staleOwner.id,
        status: TesterStatus.ACTIVE,
        verifiedAt: new Date(),
        ndaAcceptedAt: new Date(),
      },
    })
    await prisma.organisationMember.create({
      data: { organisationId: world.orgA.id, userId: staleOwner.id, orgRole: OrgMemberRole.OWNER },
    })
    staleManager = await makeUser(Role.CUSTOMER)
    await prisma.managerAssignment.create({
      data: { managerId: staleManager.id, projectId: world.projectA.id },
    })
  })

  it('tells them nothing about a new bug or a comment, and still tells the owner', async () => {
    const bug = await testerActive.post('/v1/bugs', {
      projectId: world.projectA.id,
      title: 'Login button does nothing',
      description: 'Pressing login leaves the page as it is',
      stepsToReproduce: '1. Open login 2. Press the button',
      expectedResult: 'The dashboard opens',
      actualResult: 'Nothing happens at all',
      severity: 'MEDIUM',
    })
    expect(bug.status).toBe(201)
    const comment = await testerActive.post(`/v1/bugs/${bug.body.data.id}/comments`, {
      body: 'More detail on this one',
    })
    expect(comment.status).toBe(201)

    expect(await notices(staleOwner.id)).toEqual([])
    expect(await notices(staleManager.id)).toEqual([])
    const owner = await notices(world.customerA.id)
    expect(owner.some((n) => n.type === NotificationType.BUG_REPORTED)).toBe(true)
    expect(owner.some((n) => n.type === NotificationType.MESSAGE_RECEIVED)).toBe(true)
  })

  it('tells them nothing about a submitted project, and the approvers still hear', async () => {
    seq += 1
    const project = await prisma.project.create({
      data: {
        reference: `PRJ-R10-${seq}`,
        title: 'Draft with a stale manager row',
        organisationId: world.orgA.id,
        createdById: world.customerA.id,
        status: 'DRAFT',
      },
      select: { id: true },
    })
    await prisma.managerAssignment.create({
      data: { managerId: staleManager.id, projectId: project.id },
    })
    const r = await customerA.post(`/v1/projects/${project.id}/status`, { status: 'SUBMITTED' })
    expect(r.status).toBe(200)

    const about = { link: `/app/projects/${project.id}` }
    const of = (id: string) => prisma.notification.findMany({ where: { userId: id, ...about } })
    expect(await of(staleOwner.id)).toEqual([])
    expect(await of(staleManager.id)).toEqual([])
    // With no real manager, the staff who can approve it are told.
    expect((await of(world.admin.id)).length).toBeGreaterThan(0)
  })

  it('tells them nothing about a test report, filed or approved', async () => {
    const created = await admin.post('/v1/test-cases', {
      buildId: world.projectA.buildId,
      title: 'Checkout with a saved card',
      description: 'Pay with a card already on file',
      steps: '1. Add to cart 2. Pay',
      expectedResult: 'The order is placed',
    })
    expect(created.status).toBe(201)
    await admin
      .post(`/v1/test-cases/${created.body.data.id}/assignments`, {
        testerIds: [world.testerActive.id],
      })
      .expect(201)
    const filed = await testerActive
      .post(`/v1/test-cases/${created.body.data.id}/reports`, { result: 'FAIL' })
      .expect(201)
    await admin
      .post(`/v1/test-reports/${filed.body.data.id}/review`, { decision: 'APPROVED' })
      .expect(200)

    const report = { title: { startsWith: 'A test report' } }
    const of = (id: string) => prisma.notification.findMany({ where: { userId: id, ...report } })
    expect(await of(staleOwner.id)).toEqual([])
    expect(await of(staleManager.id)).toEqual([])
    expect((await of(world.customerA.id)).length).toBeGreaterThan(0)
  })

  it('is not listed as a project contact', async () => {
    const res = await customerA.get(`/v1/projects/${world.projectA.id}`)
    const ids = JSON.stringify(res.body.data.contacts ?? [])
    expect(ids).toContain(world.customerA.id)
    expect(ids).not.toContain(staleOwner.id)
    expect(ids).not.toContain(staleManager.id)
  })

  it('does not list the team under "my organisations" for the tester', async () => {
    const tester = await Client.signIn(staleOwner.email)
    const res = await tester.get('/v1/organisations/mine')
    expect(res.status).toBe(200)
    expect(res.body.data).toEqual([])
    const owner = await customerA.get('/v1/organisations/mine')
    expect(owner.body.data.map((o: { id: string }) => o.id)).toContain(world.orgA.id)
  })
})

// ─── The last working owner ───────────────────────────────────────────────────

describe('stepping down as the last working owner', () => {
  it('counts neither a closed account nor a tester row as the owner that remains', async () => {
    const owner = await makeUser(Role.CUSTOMER)
    const closed = await makeUser(Role.CUSTOMER, { deletedAt: new Date() })
    const tester = await makeUser(Role.TESTER)
    seq += 1
    const org = await prisma.organisation.create({
      data: {
        name: `Org R10 ${seq}`,
        slug: `org-r10-${seq}`,
        status: OrganisationStatus.ACTIVE,
        members: {
          create: [
            { userId: owner.id, orgRole: OrgMemberRole.OWNER },
            { userId: closed.id, orgRole: OrgMemberRole.OWNER },
            { userId: tester.id, orgRole: OrgMemberRole.OWNER },
          ],
        },
      },
      select: { id: true },
    })
    const client = await Client.signIn(owner.email)

    const stepDown = await client.patch(`/v1/organisations/${org.id}/members/${owner.id}`, {
      orgRole: OrgMemberRole.MEMBER,
    })
    expect(stepDown.status).toBe(409)
    const leave = await client.delete(`/v1/organisations/${org.id}/members/${owner.id}`)
    expect(leave.status).toBe(409)
    const row = await prisma.organisationMember.findUnique({
      where: { organisationId_userId: { organisationId: org.id, userId: owner.id } },
      select: { orgRole: true },
    })
    expect(row?.orgRole).toBe(OrgMemberRole.OWNER)

    // The stale rows themselves can be taken away.
    const clean = await client.delete(`/v1/organisations/${org.id}/members/${tester.id}`)
    expect(clean.status).toBe(204)

    // With a second working owner, stepping down is allowed.
    const second = await makeUser(Role.CUSTOMER)
    await prisma.organisationMember.create({
      data: { organisationId: org.id, userId: second.id, orgRole: OrgMemberRole.OWNER },
    })
    const allowed = await client.patch(`/v1/organisations/${org.id}/members/${owner.id}`, {
      orgRole: OrgMemberRole.MEMBER,
    })
    expect(allowed.status).toBe(200)
  })
})
