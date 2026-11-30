import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { prisma } from '../../src/lib/prisma.js'
import { resetDatabase } from '../helpers/fixtures.js'
import { seedTriageWorld, signInAll, type Clients } from './e2e-helpers.js'

/** Opening an issue id that does not exist is a plain 404 in the normal error shape, whatever the id looks like. */
let c: Clients

beforeAll(async () => {
  await resetDatabase()
  c = await signInAll(await seedTriageWorld())
}, 120_000)

afterAll(async () => {
  await prisma.$disconnect()
})

describe('GET /v1/triage/issues/:id for an unknown id', () => {
  it.each([
    ['a well-formed id', 'cl0000000000000000000000'],
    ['a malformed id', 'not-a-real-issue'],
  ])('answers 404 NOT_FOUND for %s', async (_, id) => {
    const res = await c.admin.get(`/v1/triage/issues/${id}`).expect(404)
    expect(res.body.error).toMatchObject({ code: 'NOT_FOUND', message: 'Triage issue not found' })
  })
})
