import { beforeAll, describe, expect, it } from 'vitest'
import { prisma } from '../../src/lib/prisma.js'
import { resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'
import { Client } from '../helpers/client.js'

/** Round 10, admin pages: who may own a new organisation. */

let w: World
let admin: Client

beforeAll(async () => {
  await resetDatabase()
  w = await seedWorld()
  admin = await Client.signIn(w.admin.email)
})

const create = (name: string, ownerUserId: string) =>
  admin.post('/v1/organisations', { name, contactEmail: 'ops@new.test', ownerUserId })

describe('creating an organisation with an owner', () => {
  it('refuses a tester, as adding a member does', async () => {
    const res = await create('Tester Owned', w.testerActive.id)
    expect(res.status).toBe(400)
    expect(res.body.error.message).toMatch(/tester account cannot own/)
    expect(await prisma.organisation.count({ where: { name: 'Tester Owned' } })).toBe(0)
  })

  it('refuses a staff account and an archived account', async () => {
    expect((await create('Staff Owned', w.subAdminFull.id)).status).toBe(400)
    const gone = await prisma.user.create({
      data: {
        email: 'gone@test.local',
        passwordHash: 'x',
        role: 'USER',
        firstName: 'Gone',
        deletedAt: new Date(),
      },
    })
    expect((await create('Ghost Owned', gone.id)).status).toBe(400)
  })

  it('still makes a customer the owner', async () => {
    const res = await create('Customer Owned', w.customerB.id)
    expect(res.status).toBe(201)
    const owner = await prisma.organisationMember.findFirst({
      where: { organisationId: res.body.data.id, userId: w.customerB.id },
    })
    expect(owner?.orgRole).toBe('OWNER')
  })
})
