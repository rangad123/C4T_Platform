import { beforeAll, afterAll, describe, expect, it } from 'vitest'
import {
  AnnouncementAudience,
  AssignmentStatus,
  BugSeverity,
  BugStatus,
  OrgMemberRole,
  OrganisationStatus,
  Role,
  UserStatus,
} from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { hashPassword } from '../../src/lib/password.js'
import { generateOpaqueToken } from '../../src/lib/tokens.js'
import { PERMISSIONS } from '../../src/config/permissions.js'
import { PASSWORD, resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'
import { Client } from '../helpers/client.js'

/**
 * Round 9, access lane. Each block is one rule, asserted from both sides:
 * refused for the wrong caller, still allowed for the right one.
 */

let world: World
let admin: Client
let customerA: Client
let customerB: Client
let testerActive: Client
/** Every permission, held to the projects they manage (manages none here). */
let scoped: { id: string; client: Client }

const SCOPE = PERMISSIONS.PROJECT_SCOPE_TO_ASSIGNED
let seq = 0

async function makeUser(role: Role) {
  seq += 1
  const email = `r9-${role.toLowerCase()}-${seq}@test.local`
  const user = await prisma.user.create({
    data: {
      email,
      passwordHash: await hashPassword(PASSWORD),
      role,
      status: UserStatus.ACTIVE,
      emailVerifiedAt: new Date(),
      firstName: 'R9',
      lastName: `User-${seq}`,
    },
    select: { id: true, email: true },
  })
  return user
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

beforeAll(async () => {
  await resetDatabase()
  world = await seedWorld()
  admin = await Client.signIn(world.admin.email)
  customerA = await Client.signIn(world.customerA.email)
  customerB = await Client.signIn(world.customerB.email)
  testerActive = await Client.signIn(world.testerActive.email)
  const every = await prisma.permission.findMany({ select: { code: true } })
  scoped = await makeSubAdmin(every.map((p) => p.code))
  expect(every.some((p) => p.code === SCOPE)).toBe(true)
})

afterAll(async () => {
  await prisma.$disconnect()
})

// ─── Build summary counts only the bugs the caller may see ──────────────────

describe('build summary bug counts', () => {
  beforeAll(async () => {
    // Another tester's report on the same build. Project A does not let
    // testers see each other's bugs, so testerActive's bug list leaves it out.
    const other = await makeUser(Role.TESTER)
    await prisma.projectAssignment.create({
      data: {
        projectId: world.projectA.id,
        buildId: world.projectA.buildId,
        testerId: other.id,
        status: AssignmentStatus.ACTIVE,
      },
    })
    await prisma.bug.create({
      data: {
        reference: 'BUG-R9-0001',
        projectId: world.projectA.id,
        buildId: world.projectA.buildId,
        reportedById: other.id,
        title: 'Another tester finding',
        description: 'Not theirs to count',
        stepsToReproduce: '1.',
        severity: BugSeverity.CRITICAL,
        status: BugStatus.NEW,
      },
    })
  })

  it('gives a tester only their own reports when the build hides others', async () => {
    const res = await testerActive.get(`/v1/builds/${world.projectA.buildId}/summary`)
    expect(res.status).toBe(200)
    expect(res.body.data.bugCount).toBe(1)
    expect(res.body.data.bugsBySeverity.CRITICAL).toBe(0)
    expect(res.body.data.bugsBySeverity.HIGH).toBe(1)
  })

  it('gives a sub-admin without bug.read no counts for a project they do not manage', async () => {
    const { client } = await makeSubAdmin([PERMISSIONS.PROJECT_READ])
    const res = await client.get(`/v1/builds/${world.projectA.buildId}/summary`)
    expect(res.status).toBe(200)
    expect(res.body.data.bugCount).toBe(0)
  })

  it('still counts every bug for the customer and an admin', async () => {
    for (const client of [customerA, admin]) {
      const res = await client.get(`/v1/builds/${world.projectA.buildId}/summary`)
      expect(res.status).toBe(200)
      expect(res.body.data.bugCount).toBe(2)
      expect(res.body.data.bugsBySeverity.CRITICAL).toBe(1)
    }
  })
})

// ─── Announcements follow the author's project scope ────────────────────────

describe('announcements and a scoped sub-admin', () => {
  let onB: string

  beforeAll(async () => {
    onB = (
      await prisma.announcement.create({
        data: {
          authorId: world.admin.id,
          title: 'Project B news',
          body: 'For project B only',
          audience: AnnouncementAudience.ALL,
          projectId: world.projectB.id,
          publishedAt: new Date(),
        },
        select: { id: true },
      })
    ).id
  })

  it('refuses posting on a project they do not manage, and says nothing to its people', async () => {
    const res = await scoped.client.post('/v1/communication/announcements', {
      title: 'Not my project',
      body: 'Hello project A',
      projectId: world.projectA.id,
    })
    expect(res.status).toBe(404)
    expect(await prisma.announcement.count({ where: { title: 'Not my project' } })).toBe(0)
    expect(
      await prisma.notification.count({
        where: { userId: world.testerActive.id, title: 'Not my project' },
      }),
    ).toBe(0)
  })

  it('hides, and refuses editing or deleting, another project’s announcement', async () => {
    const list = await scoped.client.get('/v1/communication/announcements')
    expect(list.status).toBe(200)
    expect(list.body.data.map((a: { id: string }) => a.id)).not.toContain(onB)

    const one = await scoped.client.get(`/v1/communication/announcements/${onB}`)
    expect(one.status).toBe(404)

    const edit = await scoped.client.patch(`/v1/communication/announcements/${onB}`, {
      title: 'Rewritten by someone else',
    })
    expect(edit.status).toBe(404)
    const del = await scoped.client.delete(`/v1/communication/announcements/${onB}`)
    expect(del.status).toBe(404)
    expect((await prisma.announcement.findUniqueOrThrow({ where: { id: onB } })).title).toBe(
      'Project B news',
    )
  })

  it('still lets them announce on a project they manage, and an admin anywhere', async () => {
    const managed = await makeSubAdmin(
      (await prisma.permission.findMany({ select: { code: true } })).map((p) => p.code),
    )
    await prisma.managerAssignment.create({
      data: { managerId: managed.id, projectId: world.projectA.id },
    })
    const mine = await managed.client.post('/v1/communication/announcements', {
      title: 'My project news',
      body: 'Hello project A',
      projectId: world.projectA.id,
    })
    expect(mine.status).toBe(201)
    const list = await managed.client.get('/v1/communication/announcements')
    expect(list.body.data.map((a: { id: string }) => a.id)).toContain(mine.body.data.id)

    const byAdmin = await admin.post('/v1/communication/announcements', {
      title: 'Admin news on B',
      body: 'Hello project B',
      projectId: world.projectB.id,
    })
    expect(byAdmin.status).toBe(201)
    const adminList = await admin.get('/v1/communication/announcements')
    expect(adminList.body.data.map((a: { id: string }) => a.id)).toContain(onB)
  })

  it('refuses an archived project for everyone', async () => {
    const archived = await prisma.project.create({
      data: {
        reference: 'C4T-R9-ARCH',
        organisationId: world.orgA.id,
        createdById: world.customerA.id,
        title: 'Archived',
        deletedAt: new Date(),
        builds: { create: { name: 'Original build', isDefault: true } },
      },
      select: { id: true },
    })
    const res = await admin.post('/v1/communication/announcements', {
      title: 'To an archived project',
      body: 'Nobody can read this',
      projectId: archived.id,
    })
    expect(res.status).toBe(404)
  })
})

// ─── Staff ratings and badges follow the author's project scope ─────────────

describe('a scoped sub-admin rating or badging a tester', () => {
  let badgeId: string

  beforeAll(async () => {
    badgeId = (
      await prisma.badge.create({
        data: { slug: 'r9-sharp-eye', name: 'Sharp eye' },
        select: { id: true },
      })
    ).id
  })

  it('refuses a project they do not manage, the same way as a missing one', async () => {
    const rating = await scoped.client.post('/v1/ratings', {
      subjectType: 'TESTER',
      subjectUserId: world.testerOther.id,
      projectId: world.projectB.id,
      score: 1,
    })
    expect(rating.status).toBe(400)
    expect(rating.body.error.message).toBe('Project does not exist')
    expect(await prisma.rating.count({ where: { authorId: scoped.id } })).toBe(0)

    const badge = await scoped.client.post('/v1/badges/awards', {
      badgeId,
      testerUserId: world.testerOther.id,
      projectId: world.projectB.id,
    })
    expect(badge.status).toBe(400)
    expect(await prisma.testerBadge.count({ where: { awardedById: scoped.id } })).toBe(0)
  })

  it('still allows it on a managed project, and an admin anywhere', async () => {
    await prisma.managerAssignment.create({
      data: { managerId: scoped.id, projectId: world.projectB.id },
    })
    const mine = await scoped.client.post('/v1/ratings', {
      subjectType: 'TESTER',
      subjectUserId: world.testerOther.id,
      projectId: world.projectB.id,
      score: 4,
    })
    expect(mine.status).toBe(201)
    await prisma.managerAssignment.deleteMany({ where: { managerId: scoped.id } })

    const byAdmin = await admin.post('/v1/badges/awards', {
      badgeId,
      testerUserId: world.testerActive.id,
      projectId: world.projectA.id,
    })
    expect(byAdmin.status).toBe(201)
  })
})

// ─── Archived organisations are closed ──────────────────────────────────────

describe('an archived organisation', () => {
  let orgId: string
  let ownerClient: Client
  let memberId: string
  let token: string
  let inviteeEmail: string

  beforeAll(async () => {
    const owner = await makeUser(Role.CUSTOMER)
    const member = await makeUser(Role.CUSTOMER)
    memberId = member.id
    const org = await prisma.organisation.create({
      data: {
        name: 'Closed Co',
        slug: 'closed-co',
        status: OrganisationStatus.ACTIVE,
        members: {
          create: [
            { userId: owner.id, orgRole: OrgMemberRole.OWNER, joinedAt: new Date() },
            { userId: member.id, orgRole: OrgMemberRole.MEMBER, joinedAt: new Date() },
          ],
        },
      },
      select: { id: true },
    })
    orgId = org.id
    ownerClient = await Client.signIn(owner.email)

    // An invitation sent while it was open, to someone who already has an account.
    const invitee = await makeUser(Role.CUSTOMER)
    const { raw, hash } = generateOpaqueToken()
    token = raw
    await prisma.organisationInvitation.create({
      data: {
        organisationId: orgId,
        email: invitee.email,
        orgRole: OrgMemberRole.MEMBER,
        tokenHash: hash,
        invitedById: owner.id,
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    })
    inviteeEmail = invitee.email

    const archived = await admin.delete(`/v1/organisations/${orgId}`)
    expect(archived.status).toBe(200)
  })

  it('refuses its owner inviting, changing or removing members', async () => {
    const invite = await ownerClient.post(`/v1/organisations/${orgId}/invitations`, {
      email: 'r9-late-invite@test.local',
      firstName: 'Late',
    })
    expect(invite.status).toBe(404)
    expect(await prisma.user.count({ where: { email: 'r9-late-invite@test.local' } })).toBe(0)

    const promote = await ownerClient.patch(`/v1/organisations/${orgId}/members/${memberId}`, {
      orgRole: 'OWNER',
    })
    expect(promote.status).toBe(404)
    const remove = await ownerClient.delete(`/v1/organisations/${orgId}/members/${memberId}`)
    expect(remove.status).toBe(404)
    expect(await prisma.organisationMember.count({ where: { organisationId: orgId } })).toBe(2)

    const adminAdd = await admin.post(`/v1/organisations/${orgId}/members`, {
      userId: world.testerUnassigned.id,
    })
    expect(adminAdd.status).toBe(404)
  })

  it('refuses accepting its invitation while signed in, as the invitation page does', async () => {
    const invitee = await Client.signIn(inviteeEmail)
    const res = await invitee.post('/v1/organisations/invitations/accept', { token })
    expect(res.status).toBe(404)
    expect(await prisma.organisationMember.count({ where: { organisationId: orgId } })).toBe(2)
  })

  it('still lets a live organisation’s owner manage members', async () => {
    const res = await customerB.post(`/v1/organisations/${world.orgB.id}/invitations`, {
      email: 'r9-live-invite@test.local',
      firstName: 'Live',
    })
    expect(res.status).toBe(201)
  })
})

// ─── Accepting while signed in makes a customer ─────────────────────────────

describe('accepting an invitation as a signed-in USER account', () => {
  it('makes them a customer who sees the team’s projects', async () => {
    const user = await makeUser(Role.USER)
    const { raw, hash } = generateOpaqueToken()
    await prisma.organisationInvitation.create({
      data: {
        organisationId: world.orgA.id,
        email: user.email,
        orgRole: OrgMemberRole.MEMBER,
        tokenHash: hash,
        invitedById: world.customerA.id,
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    })
    const client = await Client.signIn(user.email)
    const res = await client.post('/v1/organisations/invitations/accept', { token: raw })
    expect(res.status).toBe(200)

    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).role).toBe(
      Role.CUSTOMER,
    )
    const projects = await client.get('/v1/projects')
    expect(projects.status).toBe(200)
    expect(projects.body.data.map((p: { id: string }) => p.id)).toContain(world.projectA.id)
  })
})

// ─── Customer teams are for customer-side accounts only ─────────────────────

describe('a team row left on a tester or a member of staff', () => {
  it('is removed when an admin moves a customer to tester', async () => {
    const user = await makeUser(Role.CUSTOMER)
    await prisma.organisationMember.create({
      data: { organisationId: world.orgA.id, userId: user.id, orgRole: OrgMemberRole.MEMBER },
    })
    const res = await admin.post(`/v1/users/${user.id}/role`, { role: 'TESTER' })
    expect(res.status).toBe(200)
    expect(await prisma.organisationMember.count({ where: { userId: user.id } })).toBe(0)
  })

  it('gives a tester none of the team’s customer powers', async () => {
    // A row from before this fix: an owner whose role became TESTER.
    const user = await makeUser(Role.TESTER)
    await prisma.organisationMember.create({
      data: { organisationId: world.orgA.id, userId: user.id, orgRole: OrgMemberRole.OWNER },
    })
    const client = await Client.signIn(user.email)

    expect((await client.get(`/v1/projects/${world.projectA.id}`)).status).toBe(404)
    expect((await client.get(`/v1/bugs/${world.bugA.id}`)).status).toBe(404)
    const edit = await client.patch(`/v1/projects/${world.projectA.id}`, { title: 'Taken over' })
    expect([403, 404]).toContain(edit.status)
    expect(
      (await prisma.project.findUniqueOrThrow({ where: { id: world.projectA.id } })).title,
    ).toBe('Project A')
    const invite = await client.post(`/v1/organisations/${world.orgA.id}/invitations`, {
      email: 'r9-tester-invites@test.local',
      firstName: 'Nope',
    })
    expect(invite.status).toBe(404)
    expect((await client.get(`/v1/organisations/${world.orgA.id}`)).status).toBe(404)
  })

  it('does not let a scoped sub-admin past their scope as the team’s customer', async () => {
    const sub = await makeSubAdmin([PERMISSIONS.PROJECT_READ, PERMISSIONS.BUG_READ, SCOPE])
    await prisma.organisationMember.create({
      data: { organisationId: world.orgA.id, userId: sub.id, orgRole: OrgMemberRole.OWNER },
    })
    expect((await sub.client.get(`/v1/projects/${world.projectA.id}`)).status).toBe(404)
    expect((await sub.client.get(`/v1/bugs/${world.bugA.id}`)).status).toBe(404)
  })

  it('leaves a real customer member their access', async () => {
    const member = await Client.signIn(world.customerAMember.email)
    expect((await member.get(`/v1/projects/${world.projectA.id}`)).status).toBe(200)
    expect((await member.get(`/v1/organisations/${world.orgA.id}`)).status).toBe(200)
  })
})

// ─── Archiving a project follows the caller's project scope ─────────────────

describe('archiving a project', () => {
  async function freshProject(title: string) {
    return prisma.project.create({
      data: {
        reference: `C4T-R9-${title}`,
        organisationId: world.orgB.id,
        createdById: world.customerB.id,
        title,
        builds: { create: { name: 'Original build', isDefault: true } },
      },
      select: { id: true },
    })
  }

  it('refuses a scoped sub-admin, or one without project.read, on a project they do not manage', async () => {
    const target = await freshProject('NOT-MINE')
    const noRead = await makeSubAdmin([PERMISSIONS.PROJECT_DELETE])
    for (const client of [scoped.client, noRead.client]) {
      const res = await client.delete(`/v1/projects/${target.id}`)
      expect(res.status).toBe(404)
    }
    expect((await prisma.project.findUniqueOrThrow({ where: { id: target.id } })).deletedAt).toBe(
      null,
    )
  })

  it('still lets them archive a project they manage, and an admin any', async () => {
    const mine = await freshProject('MINE')
    await prisma.managerAssignment.create({ data: { managerId: scoped.id, projectId: mine.id } })
    expect((await scoped.client.delete(`/v1/projects/${mine.id}`)).status).toBe(200)

    const other = await freshProject('ADMINS')
    expect((await admin.delete(`/v1/projects/${other.id}`)).status).toBe(200)
  })
})

// ─── The blank NDA is an administrator's setting ────────────────────────────

describe('setting the NDA template', () => {
  let fileId: string

  beforeAll(async () => {
    fileId = (
      await prisma.fileObject.create({
        data: {
          scope: 'PLATFORM_DOCUMENT',
          storageKey: 'platform_document/r9-nda.pdf',
          originalName: 'nda.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 10,
          isComplete: true,
          uploadedById: world.admin.id,
        },
        select: { id: true },
      })
    ).id
  })

  it('refuses a sub-admin holding user.write, as the Settings page does', async () => {
    const sub = await makeSubAdmin([PERMISSIONS.USER_READ, PERMISSIONS.USER_WRITE])
    const res = await sub.client.put('/v1/settings/nda-template', { fileId })
    expect(res.status).toBe(403)
    expect(await prisma.platformSetting.count({ where: { key: 'nda_template_file_id' } })).toBe(0)
  })

  it('lets an administrator set it', async () => {
    const res = await admin.put('/v1/settings/nda-template', { fileId })
    expect(res.status).toBe(200)
    expect(res.body.data.fileId).toBe(fileId)
  })
})

// ─── Linking a lead to an organisation needs organisation.read ──────────────

describe('linking a lead to an organisation', () => {
  let leadId: string

  beforeAll(async () => {
    leadId = (
      await prisma.lead.create({
        data: {
          firstName: 'Lena',
          lastName: 'Lead',
          email: 'lena@prospect.test',
          company: 'Prospect',
        },
        select: { id: true },
      })
    ).id
  })

  it('refuses a lead.write holder without organisation.read, and names nothing', async () => {
    const sub = await makeSubAdmin([PERMISSIONS.LEAD_READ, PERMISSIONS.LEAD_WRITE])
    const res = await sub.client.patch(`/v1/leads/${leadId}`, { convertedOrgId: world.orgB.id })
    expect(res.status).toBe(400)
    expect(JSON.stringify(res.body)).not.toContain('Org B')
    expect((await prisma.lead.findUniqueOrThrow({ where: { id: leadId } })).convertedOrgId).toBe(
      null,
    )
  })

  it('lets someone who sees organisations link it', async () => {
    const res = await admin.patch(`/v1/leads/${leadId}`, { convertedOrgId: world.orgB.id })
    expect(res.status).toBe(200)
    expect(res.body.data.convertedOrg.name).toBe('Org B')
  })
})
