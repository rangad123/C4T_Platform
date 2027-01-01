import { beforeAll, describe, expect, it, vi } from 'vitest'

const mail = vi.hoisted(() => ({
  sent: [] as { to: string; subject: string }[],
  inFlight: 0,
  maxInFlight: 0,
}))
vi.mock('../../src/lib/mailer.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  sendMail: vi.fn(async (message: { to: string; subject: string }) => {
    mail.inFlight += 1
    mail.maxInFlight = Math.max(mail.maxInFlight, mail.inFlight)
    await new Promise((r) => setTimeout(r, 15))
    mail.sent.push({ to: message.to, subject: message.subject })
    mail.inFlight -= 1
  }),
}))

import { AssignmentStatus, ProjectStatus, Role, UserStatus } from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { unsubscribeToken } from '../../src/lib/email/unsubscribe.js'
import { resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'
import { Client, anon } from '../helpers/client.js'

/**
 * Round 10, notifications: what a link in an email may change, when a notice
 * counts as read, and who on the platform side is told.
 */

let w: World
let admin: Client
let tActive: Client
let tNone: Client

beforeAll(async () => {
  await resetDatabase()
  w = await seedWorld()
  const sign = (u: { email: string }) => Client.signIn(u.email)
  ;[admin, tActive, tNone] = await Promise.all([
    sign(w.admin),
    sign(w.testerActive),
    sign(w.testerUnassigned),
  ])
})

const notices = (userId: string, where: Record<string, unknown> = {}) =>
  prisma.notification.findMany({ where: { userId, ...where } })

/** Email is detached from the request; give it time to go out. */
const settle = () => new Promise((r) => setTimeout(r, 400))

let seq = 0
async function project(builds = 1) {
  seq += 1
  const created = await prisma.project.create({
    data: {
      reference: `PRJ-R10N-${seq}`,
      title: `Notify project ${seq}`,
      organisationId: w.orgA.id,
      createdById: w.customerA.id,
      status: ProjectStatus.IN_PROGRESS,
      builds: {
        create: Array.from({ length: builds }, (_, i) => ({
          name: `Build ${i + 1}`,
          isDefault: i === 0,
        })),
      },
    },
    select: { id: true, title: true, builds: { select: { id: true }, orderBy: { name: 'asc' } } },
  })
  return { id: created.id, title: created.title, buildIds: created.builds.map((b) => b.id) }
}

async function staff(email: string, role: Role, extra: Record<string, unknown> = {}) {
  return prisma.user.create({
    data: {
      email,
      role,
      status: UserStatus.ACTIVE,
      emailVerifiedAt: new Date(),
      firstName: 'Staff',
      lastName: 'Test',
      ...extra,
    },
    select: { id: true, email: true },
  })
}

async function grant(userId: string, codes: string[]) {
  const perms = await prisma.permission.findMany({ where: { code: { in: codes } } })
  await prisma.userPermission.createMany({
    data: perms.map((p) => ({ userId, permissionId: p.id })),
  })
}

describe('the unsubscribe address', () => {
  it('a GET (a link scanner) does not turn email off; the POST does', async () => {
    const token = encodeURIComponent(unsubscribeToken(w.testerOther.id))
    const flag = async () =>
      (await prisma.user.findUniqueOrThrow({ where: { id: w.testerOther.id } })).emailNotifications

    const get = await anon().get(`/v1/notifications/unsubscribe?token=${token}`)
    expect(get.status).not.toBe(200)
    expect(await flag()).toBe(true)

    await anon().post(`/v1/notifications/unsubscribe?token=${token}`).expect(200)
    expect(await flag()).toBe(false)
    await anon().post(`/v1/notifications/unsubscribe?token=${token}&enable=true`).expect(200)
    expect(await flag()).toBe(true)
  })
})

describe('opening a conversation', () => {
  it('reads its notices, so the next message is emailed again', async () => {
    const mailsAbout = (subject: string) =>
      mail.sent.filter((m) => m.to === w.testerActive.email && m.subject.includes(subject)).length

    const started = await admin.post('/v1/communication/threads', {
      type: 'DIRECT',
      subject: 'Your device list',
      participantIds: [w.testerActive.id],
      message: 'Can you add your tablet?',
    })
    expect(started.status).toBe(201)
    const id = started.body.data.id as string
    await settle()
    expect(mailsAbout('Your device list')).toBe(1)

    // Unread: the second message is in the app but not emailed (the throttle).
    await admin.post(`/v1/communication/threads/${id}/messages`, { body: 'Any news?' }).expect(201)
    await settle()
    expect(mailsAbout('Your device list')).toBe(1)

    // The tester reads the conversation on its page, not from the bell.
    await tActive.get(`/v1/communication/threads/${id}`).expect(200)
    const unread = await notices(w.testerActive.id, {
      link: `/app/messages/${id}`,
      readAt: null,
    })
    expect(unread).toHaveLength(0)

    await admin
      .post(`/v1/communication/threads/${id}/messages`, { body: 'Thanks, one more thing.' })
      .expect(201)
    await settle()
    expect(mailsAbout('Your device list')).toBe(2)
  })
})

describe('the delivery side of a project whose only manager is closed', () => {
  it('an application reaches the admins', async () => {
    const p = await project()
    const gone = await staff('closed-manager@test.local', Role.SUB_ADMIN, {
      deletedAt: new Date(),
      status: UserStatus.ARCHIVED,
    })
    await prisma.managerAssignment.create({ data: { projectId: p.id, managerId: gone.id } })
    await prisma.build.update({
      where: { id: p.buildIds[0]! },
      data: { acceptsApplications: true },
    })

    await tNone.post('/v1/applications', { buildId: p.buildIds[0] }).expect(201)
    const told = await notices(w.admin.id, {
      title: { startsWith: `A tester applied to "${p.title}"` },
    })
    expect(told).toHaveLength(1)
  })
})

describe('a project announcement', () => {
  it('reaches only the sub-admins who can open it', async () => {
    const p = await project()
    // Held to assigned projects, and manages this one.
    const managing = await staff('sub-managing@test.local', Role.SUB_ADMIN)
    await grant(managing.id, ['project.read', 'project.scope_to_assigned'])
    await prisma.managerAssignment.create({ data: { projectId: p.id, managerId: managing.id } })

    const made = await admin.post('/v1/communication/announcements', {
      title: 'Staff note on this project',
      body: 'The customer asked for a pause.',
      audience: 'ADMINS',
      projectId: p.id,
    })
    expect(made.status).toBe(201)
    const told = async (userId: string) =>
      (await notices(userId, { type: 'ANNOUNCEMENT', title: 'Staff note on this project' })).length

    // subAdminFull holds every permission, `project.scope_to_assigned` included, and manages
    // nothing: the announcement 404s for them, so they are not told about it.
    expect(await told(w.subAdminFull.id)).toBe(0)
    const full = await Client.signIn(w.subAdminFull.email)
    await full.get(`/v1/communication/announcements/${made.body.data.id}`).expect(404)

    expect(await told(w.subAdminLimited.id)).toBe(1)
    expect(await told(managing.id)).toBe(1)
  })

  it('does not reach a tester whose only seat is on an archived build', async () => {
    const p = await project(2)
    await prisma.projectAssignment.create({
      data: {
        projectId: p.id,
        buildId: p.buildIds[1]!,
        testerId: w.testerUnassigned.id,
        status: AssignmentStatus.ACTIVE,
        respondedAt: new Date(),
      },
    })
    await prisma.build.update({ where: { id: p.buildIds[1]! }, data: { deletedAt: new Date() } })

    await admin
      .post('/v1/communication/announcements', {
        title: 'Testing pauses on Friday',
        body: 'No testing on Friday.',
        audience: 'TESTERS',
        projectId: p.id,
      })
      .expect(201)
    expect(
      await notices(w.testerUnassigned.id, {
        type: 'ANNOUNCEMENT',
        title: 'Testing pauses on Friday',
      }),
    ).toHaveLength(0)
  })
})

describe('an announcement whose expiry has already passed', () => {
  const past = () => new Date(Date.now() - 60_000).toISOString()

  it('rings nobody when published at once', async () => {
    await admin
      .post('/v1/communication/announcements', {
        title: 'Old news published',
        body: 'This ended yesterday.',
        audience: 'TESTERS',
        expiresAt: past(),
      })
      .expect(201)
    expect(
      await notices(w.testerActive.id, { type: 'ANNOUNCEMENT', title: 'Old news published' }),
    ).toHaveLength(0)
  })

  it('rings nobody when a draft is published', async () => {
    const draft = await admin.post('/v1/communication/announcements', {
      title: 'Old news drafted',
      body: 'This ended yesterday.',
      audience: 'TESTERS',
      publishNow: false,
      expiresAt: past(),
    })
    expect(draft.status).toBe(201)
    await admin
      .patch(`/v1/communication/announcements/${draft.body.data.id}`, { publishNow: true })
      .expect(200)
    expect(
      await notices(w.testerActive.id, { type: 'ANNOUNCEMENT', title: 'Old news drafted' }),
    ).toHaveLength(0)
  })

  it('a live one still rings its readers', async () => {
    await admin
      .post('/v1/communication/announcements', {
        title: 'Fresh news',
        body: 'Starts today.',
        audience: 'TESTERS',
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      })
      .expect(201)
    expect(
      await notices(w.testerActive.id, { type: 'ANNOUNCEMENT', title: 'Fresh news' }),
    ).toHaveLength(1)
  })
})

describe('a broadcast to many testers', () => {
  it('sends its emails a few at a time, not all at once', async () => {
    await settle()
    const testers = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        staff(`crowd-${i}@test.local`, Role.TESTER, { emailNotifications: true }),
      ),
    )
    mail.maxInFlight = 0

    const draft = await admin.post('/v1/communication/broadcasts', {
      subject: 'Regression week',
      body: 'Please retest the checkout.',
      recipientIds: testers.map((t) => t.id),
    })
    expect(draft.status).toBe(201)
    await admin.post(`/v1/communication/broadcasts/${draft.body.data.id}/send`).expect(200)

    for (let i = 0; i < 60; i++) {
      if (mail.sent.filter((m) => m.subject === 'New message: Regression week').length === 12) break
      await new Promise((r) => setTimeout(r, 50))
    }
    expect(mail.sent.filter((m) => m.subject === 'New message: Regression week')).toHaveLength(12)
    expect(mail.maxInFlight).toBeLessThanOrEqual(5)
  })
})

describe('a bug opened from an email rather than the bell', () => {
  it('reads every notice about that bug, and only the caller’s own', async () => {
    const link = `/app/bugs/${w.bugA.id}`
    await prisma.notification.createMany({
      data: [
        { userId: w.customerA.id, type: 'BUG_REPORTED', title: 'A bug was reported', link },
        { userId: w.customerA.id, type: 'MESSAGE_RECEIVED', title: 'New comment', link },
        { userId: w.customerA.id, type: 'MESSAGE_RECEIVED', title: 'Elsewhere', link: `${link}x` },
        { userId: w.admin.id, type: 'MESSAGE_RECEIVED', title: 'New comment', link },
      ],
    })
    const custA = await Client.signIn(w.customerA.email)

    const res = await custA.post('/v1/notifications/read-link', { link })
    expect(res.status).toBe(200)
    expect(res.body.data.marked).toBe(2)
    expect(await notices(w.customerA.id, { link, readAt: null })).toHaveLength(0)
    expect(await notices(w.customerA.id, { link: `${link}x`, readAt: null })).toHaveLength(1)
    expect(await notices(w.admin.id, { link, readAt: null })).toHaveLength(1)

    // Only app paths.
    await custA.post('/v1/notifications/read-link', { link: 'https://example.com' }).expect(422)
  })
})

describe('deleting an announcement', () => {
  it('takes its notices out of every bell', async () => {
    const made = await admin.post('/v1/communication/announcements', {
      title: 'Sent by mistake',
      body: 'Ignore this.',
      audience: 'TESTERS',
    })
    expect(made.status).toBe(201)
    const id = made.body.data.id as string
    const other = await admin.post('/v1/communication/announcements', {
      title: 'Still standing',
      body: 'Keep this.',
      audience: 'TESTERS',
    })
    expect(other.status).toBe(201)
    expect(await notices(w.testerActive.id, { title: 'Sent by mistake' })).toHaveLength(1)

    await admin.delete(`/v1/communication/announcements/${id}`).expect(204)
    expect(await notices(w.testerActive.id, { title: 'Sent by mistake' })).toHaveLength(0)
    expect(await notices(w.testerActive.id, { title: 'Still standing' })).toHaveLength(1)
  })
})
