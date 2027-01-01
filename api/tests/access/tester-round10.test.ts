import { beforeEach, afterAll, describe, expect, it } from 'vitest'
import { AssignmentStatus, ProjectStatus, Role, TesterStatus } from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'
import { Client } from '../helpers/client.js'

/**
 * Round 10, testers lane: roster rows after a role change, filing work with a
 * profile that is not active, an admin answering an invitation for the tester,
 * and a tester's browser versions.
 */

let world: World
let admin: Client

beforeEach(async () => {
  await resetDatabase()
  world = await seedWorld()
  admin = await Client.signIn(world.admin.email)
})

afterAll(async () => {
  await resetDatabase()
  await prisma.$disconnect()
})

const BUG = {
  title: 'Search returns no results',
  description: 'Searching for a known product returns an empty list',
  stepsToReproduce: '1. Open search 2. Type "shoes" 3. Submit',
  expectedResult: 'The expected screen appears',
  actualResult: 'Something else appears',
  severity: 'MEDIUM',
}

describe('a roster row grants nothing once its holder is no longer a tester', () => {
  it('a tester made a customer cannot open the old project or file a bug on it', async () => {
    // testerActive is ACTIVE on project A (org A) and becomes a customer of nobody's team.
    await admin.post(`/v1/users/${world.testerActive.id}/role`, { role: Role.CUSTOMER }).expect(200)
    const former = await Client.signIn(world.testerActive.email)

    const opened = await former.get(`/v1/projects/${world.projectA.id}`)
    expect(opened.status).toBe(404)
    expect(JSON.stringify(opened.body)).not.toContain('CONFIDENTIAL BRIEF A')

    const filed = await former.post('/v1/bugs', { projectId: world.projectA.id, ...BUG })
    expect(filed.status).not.toBe(201)
    expect(await prisma.bug.count({ where: { projectId: world.projectA.id } })).toBe(1)

    // The list already agreed: it never showed the project.
    const listed = await former.get('/v1/projects')
    expect(listed.status).toBe(200)
    expect((listed.body.data as { id: string }[]).map((p) => p.id)).not.toContain(world.projectA.id)
  })

  it('a tester still opens their project (control)', async () => {
    const tester = await Client.signIn(world.testerActive.email)
    const opened = await tester.get(`/v1/projects/${world.projectA.id}`)
    expect(opened.status).toBe(200)
  })
})

describe('filing work needs an active tester profile', () => {
  async function caseAssignedToActiveTester(): Promise<string> {
    const created = await admin.post('/v1/test-cases', {
      buildId: world.projectA.buildId,
      title: 'Sign in with email',
      description: 'Sign in with a known account',
      steps: '1. Open sign in 2. Submit',
      expectedResult: 'The dashboard opens',
    })
    expect(created.status).toBe(201)
    await admin
      .post(`/v1/test-cases/${created.body.data.id}/assignments`, {
        testerIds: [world.testerActive.id],
      })
      .expect(201)
    return created.body.data.id as string
  }

  it('refuses a test result from a tester sent back to pending', async () => {
    const testCaseId = await caseAssignedToActiveTester()
    await prisma.testerProfile.update({
      where: { userId: world.testerActive.id },
      data: { status: TesterStatus.PENDING },
    })
    const tester = await Client.signIn(world.testerActive.email)
    const res = await tester.post(`/v1/test-cases/${testCaseId}/reports`, { result: 'PASS' })
    expect(res.status).toBe(403)
    expect(res.body.error.message).toBe(
      'Your tester profile is not active, so you cannot report test results.',
    )
    expect(await prisma.testReport.count()).toBe(0)
  })

  it('still takes a test result from an active tester (control)', async () => {
    const testCaseId = await caseAssignedToActiveTester()
    const tester = await Client.signIn(world.testerActive.email)
    await tester.post(`/v1/test-cases/${testCaseId}/reports`, { result: 'PASS' }).expect(201)
  })

  it('the project page does not offer Report a bug to that tester', async () => {
    const tester = await Client.signIn(world.testerActive.email)
    const before = await tester.get(`/v1/projects/${world.projectA.id}`)
    expect(before.body.data.capabilities.canReportBug).toBe(true)

    await prisma.testerProfile.update({
      where: { userId: world.testerActive.id },
      data: { status: TesterStatus.PENDING },
    })
    const after = await tester.get(`/v1/projects/${world.projectA.id}`)
    expect(after.status).toBe(200)
    expect(after.body.data.capabilities.canReportBug).toBe(false)
  })
})

describe('an admin answering an invitation for the tester', () => {
  const setStatus = (status: AssignmentStatus) =>
    admin.patch(`/v1/projects/${world.projectA.id}/assignments/${world.testerInvited.id}`, {
      buildId: world.projectA.buildId,
      status,
    })

  it('refuses ACTIVE for an invited tester sent back to pending', async () => {
    await prisma.testerProfile.update({
      where: { userId: world.testerInvited.id },
      data: { status: TesterStatus.PENDING },
    })
    const res = await setStatus(AssignmentStatus.ACTIVE)
    expect(res.status).toBe(400)
    expect(res.body.error.message).toContain('is not a verified tester')
    const row = await prisma.projectAssignment.findFirstOrThrow({
      where: { projectId: world.projectA.id, testerId: world.testerInvited.id },
    })
    expect(row.status).toBe(AssignmentStatus.INVITED)
  })

  it('refuses ACCEPTED for an invited tester without the NDA', async () => {
    await prisma.testerProfile.update({
      where: { userId: world.testerInvited.id },
      data: { ndaAcceptedAt: null },
    })
    const res = await setStatus(AssignmentStatus.ACCEPTED)
    expect(res.status).toBe(400)
    expect(res.body.error.message).toContain('has not accepted the NDA')
  })

  it('refuses it on a cancelled project', async () => {
    await prisma.project.update({
      where: { id: world.projectA.id },
      data: { status: ProjectStatus.CANCELLED },
    })
    const res = await setStatus(AssignmentStatus.ACCEPTED)
    expect(res.status).toBe(409)
  })

  it('still sets an assignable invited tester ACTIVE (control)', async () => {
    const res = await setStatus(AssignmentStatus.ACTIVE)
    expect(res.status).toBe(200)
    expect(res.body.data.status).toBe(AssignmentStatus.ACTIVE)
  })
})

describe("a tester's browser version belongs to the browser", () => {
  async function catalog() {
    const chrome = await prisma.browser.create({
      data: { name: 'Chrome', versions: { create: { version: '128' } } },
      select: { id: true, versions: { select: { id: true } } },
    })
    const firefox = await prisma.browser.create({
      data: { name: 'Firefox', versions: { create: { version: '130' } } },
      select: { id: true, versions: { select: { id: true } } },
    })
    return {
      chrome: chrome.id,
      chrome128: chrome.versions[0]!.id,
      firefox: firefox.id,
      firefox130: firefox.versions[0]!.id,
    }
  }

  it('refuses a version of another browser, on add and on edit', async () => {
    const c = await catalog()
    const tester = await Client.signIn(world.testerUnassigned.email)

    const added = await tester.post('/v1/catalog/me/browsers', {
      browserId: c.chrome,
      browserVersionId: c.firefox130,
    })
    expect(added.status).toBe(400)
    expect(added.body.error.message).toBe('That version is not a version of the browser you picked')

    const good = await tester.post('/v1/catalog/me/browsers', {
      browserId: c.chrome,
      browserVersionId: c.chrome128,
    })
    expect(good.status).toBe(201)

    // Switching the browser on edit while the old version stays picked.
    const edited = await tester.patch(`/v1/catalog/me/browsers/${good.body.data.id}`, {
      browserId: c.firefox,
      browserVersionId: c.chrome128,
    })
    expect(edited.status).toBe(400)
    const row = await prisma.testerBrowser.findUniqueOrThrow({ where: { id: good.body.data.id } })
    expect(row.browserId).toBe(c.chrome)
  })
})

describe('the Testers page cannot change someone who is no longer a tester', () => {
  it('refuses to suspend a former tester, and leaves their account alone', async () => {
    await admin
      .post(`/v1/users/${world.testerUnassigned.id}/role`, { role: Role.CUSTOMER })
      .expect(200)
    const profile = await prisma.testerProfile.findUniqueOrThrow({
      where: { userId: world.testerUnassigned.id },
    })
    const res = await admin.patch(`/v1/testers/${profile.id}/status`, { status: 'SUSPENDED' })
    expect(res.status).toBe(409)
    expect(res.body.error.message).toBe(
      'This person is no longer a tester. Their account is managed in Users.',
    )
    const user = await prisma.user.findUniqueOrThrow({ where: { id: world.testerUnassigned.id } })
    expect(user.status).toBe('ACTIVE')
  })
})

describe('a tester can clear their years of experience', () => {
  it('stores an emptied box as not stated, not zero', async () => {
    const tester = await Client.signIn(world.testerUnassigned.email)
    await tester.patch('/v1/testers/me', { experienceYears: 5 }).expect(200)
    const cleared = await tester.patch('/v1/testers/me', { experienceYears: '' })
    expect(cleared.status).toBe(200)
    expect(cleared.body.data.experienceYears).toBeNull()
    // A number still saves.
    const set = await tester.patch('/v1/testers/me', { experienceYears: 3 })
    expect(set.body.data.experienceYears).toBe(3)
  })
})
