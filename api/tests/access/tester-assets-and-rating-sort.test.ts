import { beforeAll, afterAll, describe, expect, it } from 'vitest'
import { OsKind } from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'
import { Client } from '../helpers/client.js'

/**
 * A tester's assets (device OS version, browser version) reach every view
 * that shows them, and sorting testers by rating puts unrated testers last.
 */

let world: World
let admin: Client
let subAdmin: Client
let customer: Client
let tester: Client

beforeAll(async () => {
  await resetDatabase()
  world = await seedWorld()
  ;[admin, subAdmin, customer, tester] = await Promise.all([
    Client.signIn(world.admin.email),
    Client.signIn(world.subAdminLimited.email),
    Client.signIn(world.customerA.email),
    Client.signIn(world.testerActive.email),
  ])
}, 60_000)

afterAll(async () => {
  await prisma.$disconnect()
})

describe('tester assets round trip', () => {
  let profileId: string

  beforeAll(async () => {
    const android = await prisma.operatingSystem.create({
      data: { name: 'Android', kind: OsKind.MOBILE, versions: { create: { version: '14' } } },
      include: { versions: true },
    })
    const chrome = await prisma.browser.create({
      data: { name: 'Chrome', versions: { create: { version: '131' } } },
      include: { versions: true },
    })

    // The add-device form sends the typed OS name beside the catalog OS
    // version pick; the picked version must still be recorded.
    const device = await tester.post('/v1/testers/me/devices', {
      type: 'MOBILE',
      manufacturer: 'Samsung',
      model: 'Galaxy S24',
      osName: 'Android',
      osVersionRefId: android.versions[0]!.id,
      browser: 'Chrome 131',
    })
    expect(device.status).toBe(201)

    const browser = await tester.post('/v1/catalog/me/browsers', {
      browserId: chrome.id,
      browserVersionId: chrome.versions[0]!.id,
      osVersionRefId: android.versions[0]!.id,
    })
    expect(browser.status).toBe(201)

    profileId = (
      await prisma.testerProfile.findUniqueOrThrow({
        where: { userId: world.testerActive.id },
        select: { id: true },
      })
    ).id
  })

  it('shows the device OS version and browser on the tester’s own profile', async () => {
    const res = await tester.get('/v1/testers/me')
    expect(res.status).toBe(200)
    expect(res.body.data.devices[0]).toMatchObject({
      model: 'Galaxy S24',
      osName: 'Android',
      osVersion: '14',
      browser: 'Chrome 131',
    })
    const browsers = await tester.get('/v1/catalog/me/browsers')
    expect(browsers.body.data[0].browserVersion.version).toBe('131')
  })

  it('shows the same to an admin and a sub-admin', async () => {
    for (const client of [admin, subAdmin]) {
      const res = await client.get(`/v1/testers/${profileId}`)
      expect(res.status).toBe(200)
      expect(res.body.data.devices[0]).toMatchObject({ osVersion: '14', browser: 'Chrome 131' })
      expect(res.body.data.browsers[0].browserVersion.version).toBe('131')
    }
  })

  it('shows the same to a customer browsing the crowd', async () => {
    const res = await customer.get(`/v1/testers/discover/${profileId}`)
    expect(res.status).toBe(200)
    expect(res.body.data.devices).toEqual(['Samsung Galaxy S24 (Android 14)'])
    expect(res.body.data.browsers).toEqual(['Chrome 131'])
  })
})

describe('sorting testers by rating', () => {
  // testerActive 4.5, testerOther 2.0, the other two unrated.
  beforeAll(async () => {
    await prisma.testerProfile.update({
      where: { userId: world.testerActive.id },
      data: { ratingAverage: 4.5, ratingCount: 2 },
    })
    await prisma.testerProfile.update({
      where: { userId: world.testerOther.id },
      data: { ratingAverage: 2, ratingCount: 1 },
    })
  })

  const ratings = (rows: { ratingAverage: string | null }[]) =>
    rows.map((r) => (r.ratingAverage === null ? null : Number(r.ratingAverage)))

  it.each([
    ['desc', [4.5, 2, null, null]],
    ['asc', [2, 4.5, null, null]],
  ])('admin and sub-admin lists, %s, keep unrated testers last', async (order, expected) => {
    for (const client of [admin, subAdmin]) {
      const res = await client.get(`/v1/testers?sort=ratingAverage&order=${order}`)
      expect(res.status).toBe(200)
      expect(ratings(res.body.data)).toEqual(expected)
    }
  })

  it('the assignment picker and message recipients rank highest first, unrated last', async () => {
    const picker = await admin.get(
      `/v1/testers/assignment-candidates?buildId=${world.projectA.buildId}&sort=ratingAverage&order=desc`,
    )
    expect(picker.status).toBe(200)
    expect(ratings(picker.body.data)).toEqual([4.5, 2, null, null])

    const recipients = await admin.get(
      '/v1/testers/message-recipients?sort=ratingAverage&order=desc',
    )
    expect(recipients.status).toBe(200)
    expect(ratings(recipients.body.data)).toEqual([4.5, 2, null, null])
  })

  it('the customer crowd list ranks highest first, unrated last', async () => {
    const res = await customer.get('/v1/testers/discover')
    expect(res.status).toBe(200)
    expect(ratings(res.body.data)).toEqual([4.5, 2, null, null])
  })
})
