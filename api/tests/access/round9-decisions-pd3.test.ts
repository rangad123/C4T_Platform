import { beforeAll, afterAll, describe, expect, it } from 'vitest'
import {
  AssignmentStatus,
  FileScope,
  OrgMemberRole,
  OrganisationStatus,
  PaymentAccountCountry,
  PaymentMethod,
  Role,
  UserStatus,
} from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { hashPassword } from '../../src/lib/password.js'
import { encryptPaymentDetails } from '../../src/lib/payment-encryption.js'
import { PERMISSIONS } from '../../src/config/permissions.js'
import { PASSWORD, resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'
import { Client } from '../helpers/client.js'

/**
 * Round 8 + 9 owner decisions, platform lane pd3 (who may do what). Each block
 * is one decision: refused for the wrong caller, still allowed for the right one.
 */

let world: World
let admin: Client

const SCOPE = PERMISSIONS.PROJECT_SCOPE_TO_ASSIGNED
let seq = 0

async function makeUser(role: Role, firstName = 'PD3') {
  seq += 1
  return prisma.user.create({
    data: {
      email: `pd3-${role.toLowerCase()}-${seq}@test.local`,
      passwordHash: await hashPassword(PASSWORD),
      role,
      status: UserStatus.ACTIVE,
      emailVerifiedAt: new Date(),
      firstName,
      lastName: `User-${seq}`,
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

beforeAll(async () => {
  await resetDatabase()
  world = await seedWorld()
  admin = await Client.signIn(world.admin.email)
})

afterAll(async () => {
  await prisma.$disconnect()
})

// ─── r8-17, r9-26: demoting or deleting a sub-admin needs subadmin.manage ───

describe('demoting or deleting a sub-admin', () => {
  it('is refused with user.write alone', async () => {
    const actor = await makeSubAdmin([PERMISSIONS.USER_READ, PERMISSIONS.USER_WRITE])
    const target = await makeSubAdmin([PERMISSIONS.PROJECT_READ])

    const demote = await actor.client.post(`/v1/users/${target.id}/role`, { role: 'CUSTOMER' })
    expect(demote.status).toBe(403)
    const del = await actor.client.delete(`/v1/users/${target.id}`)
    expect(del.status).toBe(403)

    const row = await prisma.user.findUniqueOrThrow({ where: { id: target.id } })
    expect(row.role).toBe(Role.SUB_ADMIN)
    expect(row.deletedAt).toBeNull()
    expect(await prisma.userPermission.count({ where: { userId: target.id } })).toBe(1)
  })

  it('is allowed with subadmin.manage too, and user.write alone still manages other accounts', async () => {
    const actor = await makeSubAdmin([
      PERMISSIONS.USER_READ,
      PERMISSIONS.USER_WRITE,
      PERMISSIONS.SUBADMIN_MANAGE,
    ])
    const demoted = await makeSubAdmin([PERMISSIONS.PROJECT_READ])
    expect(
      (await actor.client.post(`/v1/users/${demoted.id}/role`, { role: 'CUSTOMER' })).status,
    ).toBe(200)
    const deleted = await makeSubAdmin([PERMISSIONS.PROJECT_READ])
    expect((await actor.client.delete(`/v1/users/${deleted.id}`)).status).toBe(200)

    const plain = await makeSubAdmin([PERMISSIONS.USER_READ, PERMISSIONS.USER_WRITE])
    const customer = await makeUser(Role.CUSTOMER)
    expect((await plain.client.delete(`/v1/users/${customer.id}`)).status).toBe(200)
  })

  it('lets a sub-admin close their own account without subadmin.manage', async () => {
    const self = await makeSubAdmin([PERMISSIONS.PROJECT_READ])
    expect((await self.client.delete('/v1/users/me')).status).toBe(200)
  })
})

// ─── r8-18: audit.read is platform-wide, and says so ────────────────────────

describe('the audit.read permission text', () => {
  it('says it covers every project and is not narrowed by the project scope', async () => {
    const res = await admin.get('/v1/users/permissions/catalogue')
    expect(res.status).toBe(200)
    const audit = res.body.data.find((p: { code: string }) => p.code === PERMISSIONS.AUDIT_READ)
    expect(audit.description).toMatch(/every project/)
    expect(audit.description).toMatch(/Not narrowed/)
  })
})

// ─── r8-19: a scoped sub-admin cannot reveal bank details ──────────────────

describe('revealing a tester’s bank details', () => {
  let accountId: string

  beforeAll(async () => {
    const row = await prisma.paymentAccount.create({
      data: {
        userId: world.testerActive.id,
        country: PaymentAccountCountry.INDIAN,
        paymentType: PaymentMethod.IND_BANK_ACCOUNT,
        secureDetails: Buffer.from('placeholder'),
      },
      select: { id: true },
    })
    accountId = row.id
    await prisma.paymentAccount.update({
      where: { id: accountId },
      data: {
        secureDetails: new Uint8Array(
          encryptPaymentDetails(
            { accountNumber: '123456789012' },
            `${accountId}:${world.testerActive.id}`,
          ),
        ),
      },
    })
  })

  it('is refused to a sub-admin held to their assigned projects, and audits nothing', async () => {
    const scoped = await makeSubAdmin([PERMISSIONS.PAYMENT_ACCOUNT_DECRYPT, SCOPE])
    const res = await scoped.client.post(`/v1/payment-accounts/${accountId}/reveal`, {
      password: PASSWORD,
    })
    expect(res.status).toBe(403)
    expect(JSON.stringify(res.body)).not.toContain('123456789012')
    expect(
      await prisma.auditLog.count({
        where: { actorId: scoped.id, action: 'payment_account.decrypted' },
      }),
    ).toBe(0)
  })

  it('still works for an unscoped holder of the permission', async () => {
    const unscoped = await makeSubAdmin([PERMISSIONS.PAYMENT_ACCOUNT_DECRYPT])
    const res = await unscoped.client.post(`/v1/payment-accounts/${accountId}/reveal`, {
      password: PASSWORD,
    })
    expect(res.status).toBe(200)
    expect(res.body.data.accountNumber).toBe('123456789012')
  })
})

// ─── r8-19a: the message recipient picker gives names, not emails ──────────

describe('the message recipient picker', () => {
  it('gives communication.write holders names without email addresses', async () => {
    const sender = await makeSubAdmin([
      PERMISSIONS.COMMUNICATION_READ,
      PERMISSIONS.COMMUNICATION_WRITE,
    ])
    const res = await sender.client.get('/v1/testers/message-recipients?limit=50')
    expect(res.status).toBe(200)
    expect(res.body.data.length).toBeGreaterThan(0)
    const active = res.body.data.find(
      (row: { user: { id: string } }) => row.user.id === world.testerActive.id,
    )
    expect(active.user.firstName).toBeTruthy()
    expect(JSON.stringify(res.body)).not.toContain('@test.local')
  })

  it('still sends, and a saved draft does not hand the addresses back', async () => {
    const sender = await makeSubAdmin([
      PERMISSIONS.COMMUNICATION_READ,
      PERMISSIONS.COMMUNICATION_WRITE,
    ])
    const draft = await sender.client.post('/v1/communication/broadcasts', {
      subject: 'Hello',
      body: 'A message to the crowd',
      recipientIds: [world.testerActive.id],
    })
    expect(draft.status).toBe(201)
    const read = await sender.client.get(`/v1/communication/broadcasts/${draft.body.data.id}`)
    expect(read.status).toBe(200)
    expect(read.body.data.recipients[0].user.id).toBe(world.testerActive.id)
    expect(JSON.stringify(read.body.data.recipients)).not.toContain(world.testerActive.email)

    const sent = await sender.client.post(`/v1/communication/broadcasts/${draft.body.data.id}/send`)
    expect(sent.status).toBe(200)
  })
})

// ─── r8-19b: removing managers ──────────────────────────────────────────────

describe('removing a manager from a project', () => {
  it('refuses a scoped sub-admin on a project they do not manage', async () => {
    const scoped = await makeSubAdmin([PERMISSIONS.MANAGER_READ, PERMISSIONS.MANAGER_WRITE, SCOPE])
    const other = await makeSubAdmin([PERMISSIONS.PROJECT_READ])
    await prisma.managerAssignment.create({
      data: { managerId: other.id, projectId: world.projectB.id },
    })
    const res = await scoped.client.delete(
      `/v1/managers/assignments/${other.id}/${world.projectB.id}`,
    )
    expect(res.status).toBe(404)
    expect(await prisma.managerAssignment.count({ where: { managerId: other.id } })).toBe(1)
  })

  it('lets a scoped sub-admin remove another sub-admin on a project they manage', async () => {
    const scoped = await makeSubAdmin([PERMISSIONS.MANAGER_READ, PERMISSIONS.MANAGER_WRITE, SCOPE])
    const other = await makeSubAdmin([PERMISSIONS.PROJECT_READ])
    await prisma.managerAssignment.createMany({
      data: [
        { managerId: scoped.id, projectId: world.projectA.id },
        { managerId: other.id, projectId: world.projectA.id },
      ],
    })
    const res = await scoped.client.delete(
      `/v1/managers/assignments/${other.id}/${world.projectA.id}`,
    )
    expect(res.status).toBe(204)
  })

  it('lets only an administrator remove an administrator', async () => {
    await prisma.managerAssignment.create({
      data: { managerId: world.admin.id, projectId: world.projectB.id },
    })
    const unscoped = await makeSubAdmin([PERMISSIONS.MANAGER_READ, PERMISSIONS.MANAGER_WRITE])
    const refused = await unscoped.client.delete(
      `/v1/managers/assignments/${world.admin.id}/${world.projectB.id}`,
    )
    expect(refused.status).toBe(403)
    expect(await prisma.managerAssignment.count({ where: { managerId: world.admin.id } })).toBe(1)

    const byAdmin = await admin.delete(
      `/v1/managers/assignments/${world.admin.id}/${world.projectB.id}`,
    )
    expect(byAdmin.status).toBe(204)
  })
})

// ─── r9-23: the last owner of a team with other members stays ───────────────

describe('closing the account of an organisation’s only owner', () => {
  async function team(withMember: boolean) {
    const owner = await makeUser(Role.CUSTOMER)
    const members: { userId: string; orgRole: OrgMemberRole; joinedAt: Date }[] = [
      { userId: owner.id, orgRole: OrgMemberRole.OWNER, joinedAt: new Date() },
    ]
    if (withMember) {
      const member = await makeUser(Role.CUSTOMER)
      members.push({ userId: member.id, orgRole: OrgMemberRole.MEMBER, joinedAt: new Date() })
    }
    seq += 1
    await prisma.organisation.create({
      data: {
        name: `Team ${seq}`,
        slug: `pd3-team-${seq}`,
        status: OrganisationStatus.ACTIVE,
        members: { create: members },
      },
    })
    return owner
  }

  it('is refused while other members exist, for the owner and for an admin', async () => {
    const owner = await team(true)
    const client = await Client.signIn(owner.email)
    const self = await client.delete('/v1/users/me')
    expect(self.status).toBe(409)
    expect(self.body.error.message).toMatch(/Make one of them an owner/)

    const byAdmin = await admin.delete(`/v1/users/${owner.id}`)
    expect(byAdmin.status).toBe(409)
    expect((await prisma.user.findUniqueOrThrow({ where: { id: owner.id } })).deletedAt).toBeNull()
  })

  it('is allowed when they are alone on the team, or another owner remains', async () => {
    const alone = await team(false)
    expect((await (await Client.signIn(alone.email)).delete('/v1/users/me')).status).toBe(200)

    const owner = await team(true)
    const org = await prisma.organisationMember.findFirstOrThrow({
      where: { userId: owner.id },
      select: { organisationId: true },
    })
    await prisma.organisationMember.updateMany({
      where: { organisationId: org.organisationId, userId: { not: owner.id } },
      data: { orgRole: OrgMemberRole.OWNER },
    })
    expect((await admin.delete(`/v1/users/${owner.id}`)).status).toBe(200)
  })
})

// ─── r9-24: a tester reads only the briefs of builds they are on ────────────

describe('a build brief for a tester on another build of the project', () => {
  let otherBuildId: string
  let ownBuildId: string
  let docId: string

  beforeAll(async () => {
    ownBuildId = world.projectA.buildId
    docId = (
      await prisma.fileObject.create({
        data: {
          scope: FileScope.PROJECT_MATERIAL,
          storageKey: 'project_material/pd3-build-b.pdf',
          originalName: 'build-b-spec.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 10,
          isComplete: true,
          uploadedById: world.customerA.id,
        },
        select: { id: true },
      })
    ).id
    otherBuildId = (
      await prisma.build.create({
        data: {
          projectId: world.projectA.id,
          name: 'Build B',
          appUrl: 'https://build-b.example.test',
          instructions: 'Build B secret scope',
          releaseNotes: 'Build B notes',
          testDocumentFileId: docId,
        },
        select: { id: true },
      })
    ).id
    await prisma.build.update({
      where: { id: ownBuildId },
      data: { appUrl: 'https://build-a.example.test', instructions: 'Build A scope' },
    })
  })

  it('leaves out the app link, instructions, notes and document of a build they are not on', async () => {
    const tester = await Client.signIn(world.testerActive.email)
    const one = await tester.get(`/v1/projects/${world.projectA.id}/builds/${otherBuildId}`)
    expect(one.status).toBe(200)
    expect(one.body.data.name).toBe('Build B')
    expect(one.body.data.appUrl).toBeNull()
    expect(one.body.data.instructions).toBeNull()
    expect(one.body.data.releaseNotes).toBeNull()
    expect(one.body.data.testDocument).toBeNull()

    const list = await tester.get(`/v1/projects/${world.projectA.id}/builds`)
    expect(list.status).toBe(200)
    const b = list.body.data.find((row: { id: string }) => row.id === otherBuildId)
    expect(b.appUrl).toBeNull()
    expect(JSON.stringify(list.body)).not.toContain('Build B secret scope')

    const file = await tester.get(`/v1/uploads/${docId}/download-url`)
    expect(file.status).toBe(403)
  })

  it('still gives them their own build’s brief, and the customer every build’s', async () => {
    const tester = await Client.signIn(world.testerActive.email)
    const own = await tester.get(`/v1/projects/${world.projectA.id}/builds/${ownBuildId}`)
    expect(own.body.data.appUrl).toBe('https://build-a.example.test')

    const customer = await Client.signIn(world.customerA.email)
    const theirs = await customer.get(`/v1/projects/${world.projectA.id}/builds/${otherBuildId}`)
    expect(theirs.body.data.appUrl).toBe('https://build-b.example.test')

    await prisma.projectAssignment.create({
      data: {
        projectId: world.projectA.id,
        buildId: otherBuildId,
        testerId: world.testerActive.id,
        status: AssignmentStatus.ACCEPTED,
      },
    })
    const now = await tester.get(`/v1/projects/${world.projectA.id}/builds/${otherBuildId}`)
    expect(now.body.data.instructions).toBe('Build B secret scope')
    await prisma.projectAssignment.deleteMany({
      where: { buildId: otherBuildId, testerId: world.testerActive.id },
    })
  })
})

// ─── r9-25: a scoped sub-admin's organisations follow their projects ────────

describe('organisations for a sub-admin held to their assigned projects', () => {
  let scoped: { id: string; client: Client }
  let spareOrgId: string

  beforeAll(async () => {
    scoped = await makeSubAdmin([
      PERMISSIONS.ORGANISATION_READ,
      PERMISSIONS.ORGANISATION_WRITE,
      PERMISSIONS.ORGANISATION_DELETE,
      PERMISSIONS.LEAD_READ,
      PERMISSIONS.LEAD_WRITE,
      SCOPE,
    ])
    await prisma.managerAssignment.create({
      data: { managerId: scoped.id, projectId: world.projectA.id },
    })
    // In scope through a managed project that is not active, so archiving is allowed.
    const spare = await prisma.organisation.create({
      data: { name: 'Spare Co', slug: 'pd3-spare', status: OrganisationStatus.ACTIVE },
      select: { id: true },
    })
    spareOrgId = spare.id
    const project = await prisma.project.create({
      data: {
        reference: 'C4T-PD3-SPARE',
        organisationId: spareOrgId,
        createdById: world.customerA.id,
        title: 'Spare draft',
        builds: { create: { name: 'Original build', isDefault: true } },
      },
      select: { id: true },
    })
    await prisma.managerAssignment.create({
      data: { managerId: scoped.id, projectId: project.id },
    })
  })

  it('lists, opens, edits and archives none outside their projects', async () => {
    const list = await scoped.client.get('/v1/organisations')
    expect(list.status).toBe(200)
    const ids = list.body.data.map((o: { id: string }) => o.id)
    expect(ids).toContain(world.orgA.id)
    expect(ids).not.toContain(world.orgB.id)

    expect((await scoped.client.get(`/v1/organisations/${world.orgB.id}`)).status).toBe(404)
    const edit = await scoped.client.patch(`/v1/organisations/${world.orgB.id}`, {
      name: 'Renamed by someone else',
    })
    expect(edit.status).toBe(404)
    expect((await scoped.client.delete(`/v1/organisations/${world.orgB.id}`)).status).toBe(404)
    const orgB = await prisma.organisation.findUniqueOrThrow({ where: { id: world.orgB.id } })
    expect(orgB.name).toBe('Org B')
    expect(orgB.deletedAt).toBeNull()

    const lead = await prisma.lead.create({
      data: { firstName: 'L', lastName: 'Lead', email: 'pd3-lead@prospect.test', company: 'P' },
      select: { id: true },
    })
    const link = await scoped.client.patch(`/v1/leads/${lead.id}`, {
      convertedOrgId: world.orgB.id,
    })
    expect(link.status).toBe(400)
  })

  it('still reaches their projects’ organisations', async () => {
    expect((await scoped.client.get(`/v1/organisations/${world.orgA.id}`)).status).toBe(200)
    expect((await scoped.client.delete(`/v1/organisations/${spareOrgId}`)).status).toBe(200)
    expect((await admin.get(`/v1/organisations/${world.orgB.id}`)).status).toBe(200)
  })
})
