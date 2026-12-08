import { beforeAll, afterAll, describe, expect, it } from 'vitest'
import { FileScope, Role, UserStatus } from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { hashPassword } from '../../src/lib/password.js'
import { isLinkedInProfileUrl } from '../../src/lib/tester-signup.js'
import { PASSWORD, resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'
import { Client, anon } from '../helpers/client.js'

/**
 * A new tester gives a resume and a LinkedIn profile when they sign up; testers
 * who joined earlier add them from their profile. The resume is private: the
 * tester and staff who read testers, nobody else.
 */

let world: World
let admin: Client
let subAdminLimited: Client
let customerA: Client
let testerActive: Client
let testerOther: Client
let subAdminNoTesters: Client

const PDF = Buffer.from('%PDF-1.4\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n')
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
const LINKEDIN = 'https://www.linkedin.com/in/new-tester'

let seq = 0
function signUp(overrides: Record<string, unknown> = {}) {
  seq += 1
  return anon()
    .post('/v1/auth/register')
    .send({
      email: `signup-${seq}@test.local`,
      password: 'LongEnoughPassword1!',
      firstName: 'New',
      intendedRole: 'TESTER',
      acceptedTerms: true,
      linkedinUrl: LINKEDIN,
      resume: { name: 'cv.pdf', data: PDF.toString('base64') },
      ...overrides,
    })
}

async function makeFile(
  uploadedById: string,
  scope: FileScope,
  originalName = 'cv.pdf',
  mimeType = 'application/pdf',
) {
  seq += 1
  return prisma.fileObject.create({
    data: {
      scope,
      storageKey: `test/tester-resume/${seq}`,
      driver: 'local',
      originalName,
      mimeType,
      sizeBytes: 10,
      uploadedById,
      isComplete: true,
    },
    select: { id: true },
  })
}

beforeAll(async () => {
  await resetDatabase()
  world = await seedWorld()
  await prisma.user.create({
    data: {
      email: 'sub-no-testers@test.local',
      passwordHash: await hashPassword(PASSWORD),
      role: Role.SUB_ADMIN,
      status: UserStatus.ACTIVE,
      emailVerifiedAt: new Date(),
      firstName: 'Sub',
    },
  })
  ;[admin, subAdminLimited, customerA, testerActive, testerOther, subAdminNoTesters] =
    await Promise.all([
      Client.signIn(world.admin.email),
      Client.signIn(world.subAdminLimited.email),
      Client.signIn(world.customerA.email),
      Client.signIn(world.testerActive.email),
      Client.signIn(world.testerOther.email),
      Client.signIn('sub-no-testers@test.local'),
    ])
})

afterAll(async () => {
  await prisma.$disconnect()
})

describe('tester sign-up', () => {
  it('refuses a tester without a LinkedIn profile', async () => {
    const res = await signUp({ linkedinUrl: undefined })
    expect(res.status).toBe(422)
    expect(res.body.error.details[0].field).toBe('linkedinUrl')
  })

  it('refuses a tester without a resume', async () => {
    const res = await signUp({ resume: undefined })
    expect(res.status).toBe(422)
    expect(res.body.error.details[0].field).toBe('resume')
  })

  it('creates nothing when it refuses', async () => {
    await signUp({ resume: undefined, email: 'refused@test.local' })
    expect(await prisma.user.count({ where: { email: 'refused@test.local' } })).toBe(0)
  })

  it('refuses a LinkedIn link that is not a profile page', async () => {
    for (const linkedinUrl of [
      'http://www.linkedin.com/in/x',
      'https://linkedin.com.evil.example/in/x',
      'https://www.linkedin.com/company/x',
      'https://example.com/in/x',
    ]) {
      expect((await signUp({ linkedinUrl })).status, linkedinUrl).toBe(422)
    }
  })

  it('refuses a resume that is not a PDF, DOC or DOCX', async () => {
    const png = PNG.toString('base64')
    expect((await signUp({ resume: { name: 'cv.png', data: png } })).status).toBe(422)
    // Renamed: the name says PDF, the bytes do not.
    expect((await signUp({ resume: { name: 'cv.pdf', data: png } })).status).toBe(422)
    // The bytes are a PDF, the name is not one of the allowed types.
    expect(
      (await signUp({ resume: { name: 'cv.html', data: PDF.toString('base64') } })).status,
    ).toBe(422)
  })

  it('refuses a resume over 5 MB', async () => {
    // One byte over: small enough to pass the request's own length cap.
    const big = Buffer.concat([PDF, Buffer.alloc(5 * 1024 * 1024 + 1 - PDF.length)])
    expect(
      (await signUp({ resume: { name: 'cv.pdf', data: big.toString('base64') } })).status,
    ).toBe(422)
  })

  it('accepts a tester with both, and files the resume privately against them', async () => {
    const res = await signUp({ email: 'applicant@test.local' })
    expect(res.status).toBe(201)

    const profile = await prisma.testerProfile.findFirstOrThrow({
      where: { user: { email: 'applicant@test.local' } },
      select: { userId: true, linkedinUrl: true, resumeFile: true },
    })
    expect(profile.linkedinUrl).toBe(LINKEDIN)
    expect(profile.resumeFile).toMatchObject({
      scope: FileScope.TESTER_DOCUMENT,
      uploadedById: profile.userId,
      originalName: 'cv.pdf',
      mimeType: 'application/pdf',
      sizeBytes: PDF.length,
      isComplete: true,
    })
  })

  it('accepts a country LinkedIn subdomain', async () => {
    expect((await signUp({ linkedinUrl: 'https://in.linkedin.com/in/someone/' })).status).toBe(201)
  })

  it('leaves customer sign-up as it was', async () => {
    const res = await anon().post('/v1/auth/register').send({
      email: 'new-customer@test.local',
      password: 'LongEnoughPassword1!',
      firstName: 'Cust',
      intendedRole: 'CUSTOMER',
      organisationName: 'Acme Ltd',
      acceptedTerms: true,
    })
    expect(res.status).toBe(201)
  })
})

describe('who can download a resume', () => {
  let resumeId: string

  beforeAll(async () => {
    const res = await signUp({ email: 'private-cv@test.local' })
    expect(res.status).toBe(201)
    const profile = await prisma.testerProfile.findFirstOrThrow({
      where: { user: { email: 'private-cv@test.local' } },
      select: { resumeFileId: true },
    })
    resumeId = profile.resumeFileId!
  })

  it('the tester themselves', async () => {
    const login = await anon()
      .post('/v1/auth/login')
      .send({ email: 'private-cv@test.local', password: 'LongEnoughPassword1!' })
    expect(login.status).toBe(200)
    const res = await anon()
      .get(`/v1/uploads/${resumeId}/download-url`)
      .set('authorization', `Bearer ${login.body.data.accessToken}`)
    expect(res.status).toBe(200)
  })

  it('staff who read testers', async () => {
    expect((await admin.get(`/v1/uploads/${resumeId}/download-url`)).status).toBe(200)
    expect((await subAdminLimited.get(`/v1/uploads/${resumeId}/download-url`)).status).toBe(200)
  })

  it('not another tester, a customer, or a Sub-Admin without tester access', async () => {
    expect((await testerOther.get(`/v1/uploads/${resumeId}/download-url`)).status).toBe(403)
    expect((await customerA.get(`/v1/uploads/${resumeId}/download-url`)).status).toBe(403)
    expect((await subAdminNoTesters.get(`/v1/uploads/${resumeId}/download-url`)).status).toBe(403)
  })

  it('appears on the profile staff review', async () => {
    const profile = await prisma.testerProfile.findFirstOrThrow({
      where: { resumeFileId: resumeId },
      select: { id: true },
    })
    const res = await admin.get(`/v1/testers/${profile.id}`)
    expect(res.status).toBe(200)
    expect(res.body.data.resumeFile.id).toBe(resumeId)
    expect(res.body.data.linkedinUrl).toBe(LINKEDIN)
  })
})

describe('an existing tester adds them from their profile', () => {
  it('attaches their own uploaded resume', async () => {
    const file = await makeFile(world.testerActive.id, FileScope.TESTER_DOCUMENT)
    const res = await testerActive.post('/v1/testers/me/resume', { fileId: file.id })
    expect(res.status).toBe(200)
    expect(res.body.data.resumeFile.id).toBe(file.id)
    expect((await testerActive.get('/v1/testers/me')).body.data.resumeFile.id).toBe(file.id)
  })

  it("refuses someone else's file", async () => {
    const file = await makeFile(world.testerOther.id, FileScope.TESTER_DOCUMENT)
    expect((await testerActive.post('/v1/testers/me/resume', { fileId: file.id })).status).toBe(403)
  })

  it('refuses a file that is not a private resume document', async () => {
    const avatar = await makeFile(world.testerActive.id, FileScope.AVATAR)
    expect((await testerActive.post('/v1/testers/me/resume', { fileId: avatar.id })).status).toBe(
      400,
    )
    const image = await makeFile(
      world.testerActive.id,
      FileScope.TESTER_DOCUMENT,
      'cv.png',
      'image/png',
    )
    expect((await testerActive.post('/v1/testers/me/resume', { fileId: image.id })).status).toBe(
      400,
    )
  })

  it('checks a new LinkedIn link, but not an older one they leave unchanged', async () => {
    expect(
      (await testerActive.patch('/v1/testers/me', { linkedinUrl: 'https://example.com/in/me' }))
        .status,
    ).toBe(400)
    expect(
      (
        await testerActive.patch('/v1/testers/me', {
          linkedinUrl: 'https://www.linkedin.com/in/me',
        })
      ).status,
    ).toBe(200)

    const legacy = 'https://www.linkedin.com/pub/old-style/1/2/3'
    await prisma.testerProfile.update({
      where: { userId: world.testerActive.id },
      data: { linkedinUrl: legacy },
    })
    const res = await testerActive.patch('/v1/testers/me', { linkedinUrl: legacy, city: 'Pune' })
    expect(res.status).toBe(200)
    expect(res.body.data.city).toBe('Pune')
  })
})

describe('isLinkedInProfileUrl', () => {
  it('accepts profile pages on linkedin.com and its subdomains', () => {
    for (const url of [
      'https://www.linkedin.com/in/jane-doe',
      'https://linkedin.com/in/jane-doe/',
      'https://uk.linkedin.com/in/jane-doe',
      'https://www.linkedin.com/in/jane-doe?trk=x',
    ]) {
      expect(isLinkedInProfileUrl(url), url).toBe(true)
    }
  })

  it('refuses anything else', () => {
    for (const url of [
      'www.linkedin.com/in/jane-doe',
      'http://www.linkedin.com/in/jane-doe',
      'https://www.linkedin.com/in/',
      'https://www.linkedin.com/in/jane/extra',
      'https://www.linkedin.com/company/acme',
      'https://evil-linkedin.com/in/jane',
      'https://linkedin.com.evil.example/in/jane',
      'https://a.b.linkedin.com/in/jane',
      'https://user:pw@www.linkedin.com/in/jane',
      'https://www.linkedin.com:8443/in/jane',
    ]) {
      expect(isLinkedInProfileUrl(url), url).toBe(false)
    }
  })
})
