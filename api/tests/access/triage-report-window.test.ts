import { beforeAll, describe, expect, it } from 'vitest'
import { resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'
import { Client } from '../helpers/client.js'
import { makeManagerOfA } from '../helpers/triage-fixtures.js'

/**
 * GET /v1/triage/report window rules (triage.service getReport, P4N): the
 * last 90 days by default, at most 366, and a 422 that says why in a sentence.
 * The report body itself is P4X's (triage-report.test.ts).
 */

let w: World
let pm: Client
let tester: Client
const DAY = 24 * 60 * 60 * 1000
const url = (q: string) => `/v1/triage/report?projectId=${w.projectA.id}${q}`

beforeAll(async () => {
  await resetDatabase()
  w = await seedWorld()
  pm = await Client.signIn((await makeManagerOfA(w)).email)
  tester = await Client.signIn(w.testerActive.email)
})

describe('report window', () => {
  it('defaults to the last 90 days', async () => {
    const res = await pm.get(url(''))
    expect(res.status).toBe(200)
    const { from, to } = res.body.data.window
    expect(Math.round((Date.parse(to) - Date.parse(from)) / DAY)).toBe(90)
  })

  it('a window over 366 days is a 422 with the sentence as its message', async () => {
    const to = new Date()
    const from = new Date(to.getTime() - 367 * DAY)
    const res = await pm.get(url(`&from=${from.toISOString()}&to=${to.toISOString()}`))
    expect(res.status).toBe(422)
    expect(res.body.error.message).toBe('A report covers at most 366 days. Pick a shorter window.')
    const ok = await pm.get(
      url(`&from=${new Date(to.getTime() - 366 * DAY).toISOString()}&to=${to.toISOString()}`),
    )
    expect(ok.status).toBe(200)
  })

  it('a reversed window is a 422 with the sentence as its message', async () => {
    const res = await pm.get(url(`&from=2026-11-20T00:00:00.000Z&to=2026-11-10T00:00:00.000Z`))
    expect(res.status).toBe(422)
    expect(res.body.error.message).toBe('The report window starts after it ends.')
  })

  it('testers get 404', async () => {
    expect((await tester.get(url(''))).status).toBe(404)
  })
})
