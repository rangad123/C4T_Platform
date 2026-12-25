import { beforeAll, describe, expect, it } from 'vitest'
import { prisma } from '../../src/lib/prisma.js'
import { resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'
import { Client } from '../helpers/client.js'
import { makeBug } from '../helpers/triage-fixtures.js'

/** Round 9, pages lane: reports, notification links and blog categories. */

let w: World
let admin: Client
let tActive: Client

beforeAll(async () => {
  await resetDatabase()
  w = await seedWorld()
  ;[admin, tActive] = await Promise.all([
    Client.signIn(w.admin.email),
    Client.signIn(w.testerActive.email),
  ])
})

describe('report by date', () => {
  it('includes the whole of the end day', async () => {
    // seedWorld's own bug is "now"; these are on fixed days long ago.
    await makeBug(w, { createdAt: new Date('2020-03-10T15:30:00.000Z') })
    await makeBug(w, { createdAt: new Date('2020-03-11T00:00:00.000Z') })

    const oneDay = await admin.get('/v1/reports/by-date?startDate=2020-03-10&endDate=2020-03-10')
    expect(oneDay.status).toBe(200)
    expect(oneDay.body.data.bugs.total).toBe(1)

    const twoDays = await admin.get('/v1/reports/by-date?startDate=2020-03-10&endDate=2020-03-11')
    expect(twoDays.body.data.bugs.total).toBe(2)

    // An instant stays an instant.
    const instant = await admin.get(
      '/v1/reports/by-date?startDate=2020-03-10T00:00:00.000Z&endDate=2020-03-10T12:00:00.000Z',
    )
    expect(instant.body.data.bugs.total).toBe(0)
  })
})

describe('a filed test report', () => {
  it('links to the build the case belongs to', async () => {
    const created = await admin.post('/v1/test-cases', {
      buildId: w.projectA.buildId,
      title: 'Pay with a saved card',
      description: 'Card already on file',
      steps: '1. Add to cart 2. Pay',
      expectedResult: 'The order is placed',
    })
    expect(created.status).toBe(201)
    const id = created.body.data.id as string
    await admin
      .post(`/v1/test-cases/${id}/assignments`, { testerIds: [w.testerActive.id] })
      .expect(201)
    const filed = await tActive.post(`/v1/test-cases/${id}/reports`, { result: 'PASS' }).expect(201)
    // Round 9 decision 9: the customer hears once a reviewer approves it.
    await admin
      .post(`/v1/test-reports/${filed.body.data.id}/review`, { decision: 'APPROVED' })
      .expect(200)

    const [notice] = await prisma.notification.findMany({
      where: { userId: w.customerA.id, title: { startsWith: 'A test report (pass)' } },
    })
    expect(notice?.link).toBe(
      `/app/projects/${w.projectA.id}?section=testing&buildId=${w.projectA.buildId}`,
    )
  })
})

describe('blog categories', () => {
  it('a cleared description is stored as none', async () => {
    const created = await admin.post('/v1/blog/categories', {
      name: 'Release notes',
      description: 'What changed',
    })
    expect(created.status).toBe(201)
    const id = created.body.data.id as string

    const cleared = await admin.patch(`/v1/blog/categories/${id}`, { description: '' })
    expect(cleared.status).toBe(200)
    const row = await prisma.blogCategory.findUniqueOrThrow({ where: { id } })
    expect(row.description).toBeNull()
  })
})
