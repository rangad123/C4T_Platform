import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { prisma } from '../../src/lib/prisma.js'
import { resetDatabase } from '../helpers/fixtures.js'
import {
  AI_MESSAGES,
  INCOMPLETE,
  ScriptedAi,
  UPI_500,
  projectSettled,
  seedTriageWorld,
  setScriptedAi,
  signInAll,
  type TriageWorld,
} from './e2e-helpers.js'

/**
 * Triage on request: a new report waits until someone on the platform side
 * clicks Triage or Triage all, which takes only the reports that need it.
 */

let w: TriageWorld
let c: Awaited<ReturnType<typeof signInAll>>
const ai = new ScriptedAi()

beforeAll(async () => {
  await resetDatabase()
  w = await seedTriageWorld()
  c = await signInAll(w)
  await setScriptedAi(ai)
}, 60_000)

afterAll(async () => {
  await setScriptedAi(null)
  await prisma.$disconnect()
})

const project = () => w.projectA.id
async function file(report: object): Promise<string> {
  const res = await c.tester.post('/v1/bugs', { projectId: project(), ...report }).expect(201)
  return res.body.data.id as string
}
async function view() {
  return (await c.admin.get(`/v1/triage/state?projectId=${project()}`).expect(200)).body.data
}
const stateOf = async (bugId: string) =>
  (await view()).bugs.find((b: { bugId: string }) => b.bugId === bugId)
async function start(bugId?: string) {
  const res = await c.admin
    .post('/v1/triage/start', { projectId: project(), ...(bugId ? { bugId } : {}) })
    .expect(202)
  const until = Date.now() + 20_000
  while (!(await projectSettled(project())) && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 50))
  }
  return res.body.data.started as number
}

describe('triage on request', () => {
  let first: string
  let second: string

  it('does nothing to a new report until asked', async () => {
    first = await file(UPI_500.first)
    expect(await stateOf(first)).toMatchObject({ state: 'none', issueId: null })
    expect(await prisma.triageRun.count({ where: { bugId: first } })).toBe(0)
  })

  it('only the platform side may start it; a customer sees only what was triaged', async () => {
    const body = { projectId: project() }
    await c.customerA.post('/v1/triage/start', body).expect(403)
    await c.tester.post('/v1/triage/start', body).expect(404)
    const seen = await c.customerA.get(`/v1/triage/state?projectId=${project()}`).expect(200)
    expect(seen.body.data.bugs.every((b: { issueId: string | null }) => b.issueId)).toBe(true)
    expect(seen.body.data.summary.notTriaged).toBe(0)
  })

  it('triages one report on the clicker’s key', async () => {
    ai.reset()
    expect(await start(first)).toBe(1)
    expect(await stateOf(first)).toMatchObject({ state: 'done' })
    expect(ai.calls.map((x) => x.userId)).toContain(w.admin.id)
    expect(await start(first)).toBe(0)
  })

  it('Triage all takes only new, failed and updated reports', async () => {
    second = await file(INCOMPLETE) // unrelated: its own issue
    ai.mode = 'NO_KEY'
    expect(await start()).toBeGreaterThanOrEqual(1)
    const failed = await stateOf(second)
    expect(failed).toMatchObject({ state: 'failed', message: AI_MESSAGES.NO_KEY })
    expect((await stateOf(first)).state).toBe('done')

    // The customer sees it as triaged, with no word of the failure anywhere.
    const seen = (await c.customerA.get(`/v1/triage/state?projectId=${project()}`).expect(200)).body
      .data
    expect(seen.canRun).toBe(false)
    expect(new Set(seen.bugs.map((b: { state: string }) => b.state))).toEqual(new Set(['done']))
    expect(seen.summary).toMatchObject({ failed: 0, running: 0 })
    const issue = await c.customerA.get(`/v1/triage/issues/${failed.issueId}`).expect(200)
    expect(issue.body.data.runs.length).toBeGreaterThan(0)
    expect(JSON.stringify(issue.body)).not.toContain(AI_MESSAGES.NO_KEY)
    const run = await prisma.triageRun.findFirstOrThrow({
      where: { issueId: failed.issueId, message: AI_MESSAGES.NO_KEY },
    })
    const theirs = await c.customerA.get(`/v1/triage/runs/${run.id}`).expect(200)
    expect(theirs.body.data.message).toBeNull()
    const ours = await c.admin.get(`/v1/triage/runs/${run.id}`).expect(200)
    expect(ours.body.data.message).toBe(AI_MESSAGES.NO_KEY)

    ai.mode = 'ok'
    await start()
    expect((await view()).summary).toMatchObject({ failed: 0, changed: 0, notTriaged: 0 })
    expect(await start()).toBe(0)

    await c.tester.patch(`/v1/bugs/${first}`, { actualResult: 'Now it times out.' }).expect(200)
    expect((await stateOf(first)).state).toBe('changed')
    expect(await start()).toBe(1)
    expect((await stateOf(first)).state).toBe('done')
  })

  it('counts a reporter’s later comment as an update, but not a staff one', async () => {
    const comment = (authorId: string) =>
      prisma.bugComment.create({ data: { bugId: second, authorId, body: 'More detail.' } })
    await comment(w.admin.id)
    expect((await stateOf(second)).state).toBe('done')
    await comment(w.testerActive.id)
    expect((await stateOf(second)).state).toBe('changed')
  })

  it('a report moved into an issue never analysed reads as updated, not failed', async () => {
    await start()
    const { issueId } = await stateOf(second)
    await prisma.triageRun.deleteMany({ where: { issueId } })
    expect((await stateOf(second)).state).toBe('changed')
  })
})
