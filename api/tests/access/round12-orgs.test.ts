import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  AssignmentStatus,
  BugSeverity,
  OrganisationStatus,
  OrgMemberRole,
  ProjectApplicationStatus,
  ProjectStatus,
  Role,
  UserStatus,
} from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { PERMISSIONS } from '../../src/config/permissions.js'
import { resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'
import { Client } from '../helpers/client.js'

/** Round 12: archiving and suspending an organisation, and who hears a tester's answer. */

let w: World
let admin: Client
let custA: Client
let custB: Client
let n = 0

beforeAll(async () => {
  await resetDatabase()
  w = await seedWorld()
  ;[admin, custA, custB] = await Promise.all([
    Client.signIn(w.admin.email),
    Client.signIn(w.customerA.email),
    Client.signIn(w.customerB.email),
  ])
}, 60_000)

afterAll(async () => {
  await prisma.$disconnect()
})

/** An organisation owned by customer B, with one project per status given. */
async function makeOrg(statuses: ProjectStatus[] = []) {
  n += 1
  const org = await prisma.organisation.create({
    data: {
      name: `Org ${n}`,
      slug: `r12-org-${n}`,
      status: OrganisationStatus.ACTIVE,
      members: { create: { userId: w.customerB.id, orgRole: OrgMemberRole.OWNER } },
      projects: {
        create: statuses.map((status, i) => ({
          reference: `C4T-R12-${n}-${i}`,
          title: `${status} project ${n}`,
          status,
          createdById: w.customerB.id,
          builds: { create: { name: 'Original build', isDefault: true } },
        })),
      },
    },
    select: {
      id: true,
      projects: {
        orderBy: { reference: 'asc' },
        select: { id: true, title: true, reference: true, builds: { select: { id: true } } },
      },
    },
  })
  return org
}

const isArchived = async (id: string) =>
  (await prisma.organisation.findUniqueOrThrow({ where: { id } })).deletedAt !== null

const topUp = (orgId: string, amountMinor: number, currency = 'INR') =>
  admin.post(`/v1/org-finance/organisations/${orgId}/top-ups`, {
    amountMinor,
    currency,
    key: `r12-top-up-${orgId}`,
  })

/** Runs `inside` while `request` waits for the organisation's wallet lock, then lets it go on. */
async function whileWalletLocked<T>(
  orgId: string,
  request: () => Promise<T>,
  inside: (db: Parameters<Parameters<typeof prisma.$transaction>[0]>[0]) => Promise<unknown>,
): Promise<T> {
  let pending!: Promise<T>
  await prisma.$transaction(async (db) => {
    await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`org-wallet:${orgId}`}))`
    pending = Promise.resolve(request())
    await expect
      .poll(
        async () =>
          (
            await db.$queryRaw<{ waiting: bigint }[]>`
              SELECT count(*) AS waiting FROM pg_locks l
              JOIN pg_database d ON d.oid = l.database AND d.datname = current_database()
              WHERE l.locktype = 'advisory' AND NOT l.granted`
          )[0]!.waiting,
        { timeout: 4000 },
      )
      .toBe(1n)
    await inside(db)
  })
  return pending
}

describe('archiving an organisation that still has money', () => {
  it('is refused for free balance, and names the amount in the wallet’s currency', async () => {
    const org = await makeOrg()
    await prisma.organisation.update({ where: { id: org.id }, data: { walletCurrency: 'USD' } })
    expect((await topUp(org.id, 50_000, 'USD')).status).toBe(201)

    const res = await admin.delete(`/v1/organisations/${org.id}`)
    expect(res.status).toBe(409)
    expect(res.body.error.message).toBe(
      "This organisation's wallet still holds $500.00. An organisation with money in its wallet cannot be archived. Suspend it instead.",
    )
    expect(await isArchived(org.id)).toBe(false)
  })

  it('is refused for money set aside for a build alone, and its projects are left as they were', async () => {
    const org = await makeOrg([ProjectStatus.COMPLETED])
    const project = org.projects[0]!
    await topUp(org.id, 20_000)
    const lock = await admin.post(`/v1/org-finance/builds/${project.builds[0]!.id}/lock`, {
      amountMinor: 20_000,
      key: `r12-lock-${org.id}`,
    })
    expect(lock.status).toBe(201)

    const res = await admin.delete(`/v1/organisations/${org.id}`)
    expect(res.status).toBe(409)
    expect(res.body.error.message).toContain(
      'still holds ₹200.00, ₹200.00 of it set aside for builds',
    )
    expect(await isArchived(org.id)).toBe(false)
    expect(await prisma.project.findUniqueOrThrow({ where: { id: project.id } })).toMatchObject({
      status: ProjectStatus.COMPLETED,
      deletedAt: null,
    })
  })

  it('sees a top-up that lands while the archive is on its way', async () => {
    const org = await makeOrg()
    const res = await whileWalletLocked(
      org.id,
      async () => admin.delete(`/v1/organisations/${org.id}`),
      (db) =>
        db.organisation.update({ where: { id: org.id }, data: { walletBalanceMinor: 1_000n } }),
    )
    expect(res.status).toBe(409)
    expect(await isArchived(org.id)).toBe(false)
  })

  it('refuses a top-up that arrives as the organisation is archived', async () => {
    const org = await makeOrg()
    const res = await whileWalletLocked(
      org.id,
      async () => topUp(org.id, 1_000),
      (db) => db.organisation.update({ where: { id: org.id }, data: { deletedAt: new Date() } }),
    )
    expect(res.status).toBe(404)
    const after = await prisma.organisation.findUniqueOrThrow({ where: { id: org.id } })
    expect(after.walletBalanceMinor).toBe(0n)
    expect(await prisma.transaction.count({ where: { organisationId: org.id } })).toBe(0)
  })
})

describe('the status label of an organisation', () => {
  it('cannot be set to Archived, but a record that carries it can be saved and moved on', async () => {
    const id = w.orgA.id
    const set = (status: string) => admin.patch(`/v1/organisations/${id}`, { status })
    const refused = await set('ARCHIVED')
    expect(refused.status).toBe(400)
    expect(
      (await admin.post('/v1/organisations', { name: 'New Co', status: 'ARCHIVED' })).status,
    ).toBe(422)

    await prisma.organisation.update({ where: { id }, data: { status: 'ARCHIVED' } })
    expect((await set('ARCHIVED')).status).toBe(200)
    expect((await set('ACTIVE')).status).toBe(200)
  })
})

describe('archiving an organisation with projects', () => {
  it('archives what is left, closes waiting applications, and shuts its members out', async () => {
    const org = await makeOrg([ProjectStatus.DRAFT, ProjectStatus.COMPLETED])
    const [draft, done] = org.projects as [(typeof org.projects)[0], (typeof org.projects)[0]]
    const application = await prisma.projectApplication.create({
      data: {
        projectId: draft.id,
        buildId: draft.builds[0]!.id,
        testerId: w.testerUnassigned.id,
      },
    })
    expect((await custB.get(`/v1/projects/${draft.id}`)).status).toBe(200)

    const res = await admin.delete(`/v1/organisations/${org.id}`)
    expect(res.status).toBe(200)

    const projects = await prisma.project.findMany({ where: { organisationId: org.id } })
    expect(projects.every((p) => p.deletedAt && p.status === ProjectStatus.CANCELLED)).toBe(true)
    expect(
      await prisma.projectApplication.findUniqueOrThrow({ where: { id: application.id } }),
    ).toMatchObject({
      status: ProjectApplicationStatus.WITHDRAWN,
      decisionNote: 'This project was archived, so the application was closed.',
    })
    for (const project of [draft, done]) {
      expect((await custB.get(`/v1/projects/${project.id}`)).status).toBe(404)
    }
    const submit = await custB.post(`/v1/projects/${draft.id}/status`, { status: 'SUBMITTED' })
    expect(submit.status).toBe(404)
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'organisation.archived', entityId: org.id },
    })
    expect((audit.after as { archivedProjectIds: string[] }).archivedProjectIds.sort()).toEqual(
      [draft.id, done.id].sort(),
    )
  })

  it('is refused while a project is live, names it, and archives nothing', async () => {
    for (const status of [
      ProjectStatus.SUBMITTED,
      ProjectStatus.APPROVED,
      ProjectStatus.IN_PROGRESS,
      ProjectStatus.PAUSED,
    ]) {
      const org = await makeOrg([ProjectStatus.DRAFT, status])
      const live = org.projects[1]!
      const res = await admin.delete(`/v1/organisations/${org.id}`)
      expect(res.status).toBe(409)
      expect(res.body.error.message).toBe(
        `Complete, cancel or archive the projects still awaiting approval or under way first: ${live.title} (${live.reference}).`,
      )
      expect(await isArchived(org.id)).toBe(false)
      expect(
        await prisma.project.count({ where: { organisationId: org.id, deletedAt: null } }),
      ).toBe(2)
    }
  })

  it('does not let a sub-admin held to their projects archive, or learn of, the others', async () => {
    const org = await makeOrg([ProjectStatus.DRAFT, ProjectStatus.IN_PROGRESS])
    const { passwordHash } = await prisma.user.findUniqueOrThrow({ where: { id: w.admin.id } })
    const scoped = await prisma.user.create({
      data: {
        email: 'r12-scoped@test.local',
        passwordHash,
        role: Role.SUB_ADMIN,
        status: UserStatus.ACTIVE,
        emailVerifiedAt: new Date(),
        permissions: {
          create: [
            PERMISSIONS.ORGANISATION_READ,
            PERMISSIONS.ORGANISATION_DELETE,
            PERMISSIONS.PROJECT_SCOPE_TO_ASSIGNED,
          ].map((code) => ({ permission: { connect: { code } } })),
        },
      },
    })
    await prisma.managerAssignment.create({
      data: { projectId: org.projects[0]!.id, managerId: scoped.id },
    })
    const client = await Client.signIn(scoped.email)
    const res = await client.delete(`/v1/organisations/${org.id}`)
    expect(res.status).toBe(409)
    expect(res.body.error.message).toBe(
      'This organisation has projects you do not have access to. Ask an administrator to archive it.',
    )
    expect(await prisma.project.count({ where: { organisationId: org.id, deletedAt: null } })).toBe(
      2,
    )
  })

  it('shuts members out of projects an organisation archived earlier still has', async () => {
    const org = await makeOrg([ProjectStatus.IN_PROGRESS])
    const project = org.projects[0]!
    const bug = await prisma.bug.create({
      data: {
        reference: `BUG-R12-${n}`,
        projectId: project.id,
        buildId: project.builds[0]!.id,
        reportedById: w.testerOther.id,
        title: 'Left behind',
        description: 'x',
        stepsToReproduce: 'x',
        severity: BugSeverity.LOW,
      },
    })
    const award = await prisma.testerBadge.create({
      data: {
        badge: { create: { slug: `r12-badge-${n}`, name: `Badge ${n}`, description: 'x' } },
        tester: { connect: { id: w.testerOther.id } },
        awardedBy: { connect: { id: w.customerB.id } },
        project: { connect: { id: project.id } },
      },
    })
    const notice = await prisma.announcement.create({
      data: {
        authorId: w.admin.id,
        title: 'On the project',
        body: 'x',
        projectId: project.id,
        publishedAt: new Date(),
      },
    })
    const lists = async () => {
      const paths = ['/projects', '/bugs', '/badges/awards', '/communication/announcements']
      const pages = await Promise.all(paths.map((path) => custB.get(`/v1${path}`)))
      return pages.flatMap((page) => page.body.data.map((row: { id: string }) => row.id))
    }
    const all = [project.id, bug.id, award.id, notice.id]
    expect(await lists()).toEqual(expect.arrayContaining(all))

    await prisma.organisation.update({
      where: { id: org.id },
      data: { deletedAt: new Date(), status: OrganisationStatus.ARCHIVED },
    })
    expect((await lists()).filter((id) => all.includes(id))).toEqual([])
    expect((await custB.get(`/v1/projects/${project.id}`)).status).toBe(404)
    expect((await custB.get(`/v1/bugs/${bug.id}`)).status).toBe(404)
  })
})

describe('a suspended organisation', () => {
  let draftId: string
  const create = (client: Client) =>
    client.post('/v1/projects', { title: 'Another project', organisationId: w.orgA.id })
  const invite = (client: Client, email: string) =>
    client.post(`/v1/organisations/${w.orgA.id}/invitations`, { email, firstName: 'New' })

  beforeAll(async () => {
    draftId = (await create(custA)).body.data.id
    await prisma.organisation.update({
      where: { id: w.orgA.id },
      data: { status: OrganisationStatus.SUSPENDED },
    })
  })
  afterAll(async () => {
    await prisma.organisation.update({
      where: { id: w.orgA.id },
      data: { status: OrganisationStatus.ACTIVE },
    })
  })

  it('cannot create a project, submit one or invite anyone', async () => {
    const before = await prisma.project.count()
    for (const res of [
      await create(custA),
      await custA.post(`/v1/projects/${draftId}/status`, { status: 'SUBMITTED' }),
      await invite(custA, 'r12-refused@test.local'),
      // Someone with an account would be added at once.
      await invite(custA, w.customerB.email),
    ]) {
      expect(res.status).toBe(403)
      expect(res.body.error.message).toBe(
        'Your organisation is suspended, so you cannot create or submit projects or invite people. Contact your account manager.',
      )
    }
    expect(await prisma.project.count()).toBe(before)
    expect((await prisma.project.findUniqueOrThrow({ where: { id: draftId } })).status).toBe(
      ProjectStatus.DRAFT,
    )
    expect(await prisma.user.count({ where: { email: 'r12-refused@test.local' } })).toBe(0)
  })

  it('goes on reading and working on what runs, and may drop a draft', async () => {
    const page = await custA.get(`/v1/projects/${w.projectA.id}`)
    expect(page.status).toBe(200)
    expect(page.body.data.capabilities.canInviteTeam).toBe(false)
    const comment = await custA.post(`/v1/bugs/${w.bugA.id}/comments`, { body: 'Looking at it' })
    expect(comment.status).toBe(201)
    const spare = await admin.post('/v1/projects', { title: 'Spare', organisationId: w.orgA.id })
    const drop = await custA.post(`/v1/projects/${spare.body.data.id}/status`, {
      status: 'CANCELLED',
    })
    expect(drop.status).toBe(200)
  })

  it('does not hold back staff acting for it', async () => {
    expect((await create(admin)).status).toBe(201)
    expect((await invite(admin, 'r12-by-staff@test.local')).status).toBe(201)
    const submit = await admin.post(`/v1/projects/${draftId}/status`, { status: 'SUBMITTED' })
    expect(submit.status).toBe(200)
  })
})

describe('a tester’s answer to an invitation', () => {
  beforeEach(async () => {
    await prisma.notification.deleteMany()
    await prisma.projectAssignment.updateMany({
      where: { projectId: w.projectA.id, testerId: w.testerInvited.id },
      data: { status: AssignmentStatus.INVITED, respondedAt: null },
    })
  })

  async function answer(response: 'ACCEPTED' | 'DECLINED') {
    const tester = await Client.signIn(w.testerInvited.email)
    const res = await tester.post(`/v1/projects/${w.projectA.id}/respond`, {
      buildId: w.projectA.buildId,
      response,
      notes: 'Only free at weekends',
    })
    expect(res.status).toBe(200)
    const told = await prisma.notification.findMany({
      where: { type: 'PROJECT_ASSIGNED', title: { startsWith: 'A tester' } },
      select: { userId: true, body: true },
    })
    expect(told.every((t) => t.body === 'Only free at weekends')).toBe(true)
    return told.map((t) => t.userId).sort()
  }

  it('reaches the staff who can assign testers when the project has no manager', async () => {
    // Not the customer who created the project, nor a sub-admin who cannot assign or open it.
    expect(await answer('DECLINED')).toEqual([w.admin.id])
  })

  it('reaches the project’s managers only', async () => {
    await prisma.managerAssignment.create({
      data: { projectId: w.projectA.id, managerId: w.subAdminLimited.id },
    })
    expect(await answer('ACCEPTED')).toEqual([w.subAdminLimited.id])
  })
})
