import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { prisma } from '../../src/lib/prisma.js'
import { DUPLICATE_CHECK_FAILED } from '../../src/modules/triage/lifecycle/runs.js'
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
/** The reports the AI was asked to analyse since the n-th call. */
const analysed = (since: number) =>
  ai.calls
    .slice(since)
    .filter((x) => x.task === 'analyse')
    .flatMap((x) => x.bugIds)
const stateOf = async (bugId: string) =>
  (await view()).bugs.find((b: { bugId: string }) => b.bugId === bugId)
async function start() {
  const res = await c.admin.post('/v1/triage/start', { projectId: project() }).expect(202)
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

  it('triages the new reports on the clicker’s key, and a second click does nothing', async () => {
    ai.reset()
    expect(await start()).toBeGreaterThanOrEqual(1)
    expect(await stateOf(first)).toMatchObject({ state: 'done' })
    expect(ai.calls.map((x) => x.userId)).toContain(w.admin.id)
    const calls = ai.calls.length
    expect(await start()).toBe(0)
    expect(ai.calls).toHaveLength(calls)
  })

  it('Triage all takes new, updated and failed reports, never ones triaged and not edited since', async () => {
    second = await file(INCOMPLETE) // unrelated: its own issue
    ai.mode = 'NO_KEY'
    const before = ai.calls.length
    expect(await start()).toBe(1)
    expect(analysed(before)).toEqual([second])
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

    // Triage all takes the failed one again, and only it: the triaged, unedited ones are left alone.
    const asked0 = ai.calls.length
    expect(await start()).toBe(1)
    expect(analysed(asked0)).toEqual([second])
    expect((await stateOf(second)).state).toBe('failed')

    ai.mode = 'ok'
    const asked1 = ai.calls.length
    expect(await start()).toBe(1)
    expect(analysed(asked1)).toEqual([second])
    expect((await view()).summary).toMatchObject({ failed: 0, changed: 0, notTriaged: 0 })
    expect(await start()).toBe(0)

    const asked = ai.calls.length
    await c.tester.patch(`/v1/bugs/${first}`, { actualResult: 'Now it times out.' }).expect(200)
    expect((await stateOf(first)).state).toBe('changed')
    expect(await start()).toBe(1)
    expect(analysed(asked)).toEqual([first])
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

  it('shows how far this Triage all has got: its reports, counted once, and how many are finished', async () => {
    expect((await view()).progress).toBeNull()
    // Later than every run the earlier tests made, so only these rows make up the batch.
    const t = Date.now() + 3_600_000
    const issues = {
      first: (await stateOf(first)).issueId,
      second: (await stateOf(second)).issueId,
    }
    const at = (ms: number) => new Date(t + ms)
    const row = (data: object) =>
      prisma.triageRun.create({ data: { projectId: project(), ...data } as never })
    const ids = (
      await Promise.all([
        // `first` was new: placed, and its analysis queued as that ended, which is still running.
        row({
          kind: 'INGEST',
          bugId: first,
          status: 'DONE',
          createdAt: at(0),
          finishedAt: at(2_000),
        }),
        row({
          kind: 'ANALYSE',
          bugId: first,
          issueId: issues.first,
          status: 'RUNNING',
          createdAt: at(2_000),
          startedAt: at(2_500),
        }),
        // `second` was retried and has finished.
        row({
          kind: 'ANALYSE',
          bugId: second,
          issueId: issues.second,
          status: 'DONE',
          createdAt: at(0),
          finishedAt: at(9_000),
        }),
        // Triaged by an earlier click, hours ago: not part of this one.
        row({
          kind: 'ANALYSE',
          bugId: second,
          issueId: issues.second,
          status: 'FAILED',
          createdAt: new Date(t - 3 * 3_600_000),
        }),
      ])
    ).map((r) => r.id)
    try {
      expect((await view()).progress).toEqual({ done: 1, total: 2 })
      const theirs = (await c.customerA.get(`/v1/triage/state?projectId=${project()}`).expect(200))
        .body.data
      expect(theirs.progress).toBeNull()
    } finally {
      await prisma.triageRun.deleteMany({ where: { id: { in: ids } } })
    }
    expect((await view()).progress).toBeNull()
  })

  it('says what was done and why, newest first; a customer is not told what failed', async () => {
    const mine = (await c.admin.get(`/v1/triage/activity?projectId=${project()}`).expect(200)).body
      .data.items as { what: string; why: string | null }[]
    const text = mine.map((i) => `${i.what} ${i.why ?? ''}`).join('\n')
    expect(text).toMatch(/became its own issue/)
    expect(text).toMatch(/AI analysed TRI-[\d-]+: suggested severity \w+, priority P\d/)
    expect(text).toContain(AI_MESSAGES.NO_KEY)
    expect(text).toMatch(/did not run/)
    // A saved analysis whose duplicate check failed: the platform is told, the customer is not.
    const done = await prisma.triageRun.findFirstOrThrow({
      where: { projectId: project(), kind: 'ANALYSE', status: 'DONE', message: null },
    })
    await prisma.triageRun.update({
      where: { id: done.id },
      data: { message: DUPLICATE_CHECK_FAILED },
    })
    const note = (items: { why: string | null }[]) =>
      items.some((i) => i.why?.includes('duplicate check'))

    const theirs = (await c.customerA.get(`/v1/triage/activity?projectId=${project()}`).expect(200))
      .body.data.items as { what: string; why: string | null }[]
    const seen = theirs.map((i) => `${i.what} ${i.why ?? ''}`).join('\n')
    expect(seen).toMatch(/AI analysed/)
    expect(seen).not.toContain(AI_MESSAGES.NO_KEY)
    expect(seen).not.toMatch(/did not run/)
    expect(note(theirs)).toBe(false)
    expect(
      note(
        (await c.admin.get(`/v1/triage/activity?projectId=${project()}`).expect(200)).body.data
          .items,
      ),
    ).toBe(true)
    await prisma.triageRun.update({ where: { id: done.id }, data: { message: null } })
    await c.tester.get(`/v1/triage/activity?projectId=${project()}`).expect(404)
  })

  it('a report whose placement failed is new again', async () => {
    const lost = await file(UPI_500.first)
    await prisma.triageRun.create({
      data: {
        projectId: project(),
        kind: 'INGEST',
        bugId: lost,
        status: 'FAILED',
        message: 'Triage could not finish.',
      },
    })
    expect(await stateOf(lost)).toMatchObject({
      state: 'none',
      message: 'Triage could not finish.',
    })
    expect(await start()).toBeGreaterThanOrEqual(1)
    expect((await stateOf(lost)).state).toBe('done')
  })

  it('a report moved into an issue never analysed reads as updated, not failed', async () => {
    await start()
    const { issueId } = await stateOf(second)
    await prisma.triageRun.deleteMany({ where: { issueId } })
    expect((await stateOf(second)).state).toBe('changed')
  })
})

describe('choosing the AI key', () => {
  it('lists the keys the platform side may use, and nothing to anyone else', async () => {
    ai.reset()
    const res = await c.admin.get(`/v1/triage/ai-keys?projectId=${project()}`).expect(200)
    expect(res.body.data).toMatchObject({ ok: true, chosenId: 'key-a' })
    expect(res.body.data.keys.map((k: { label: string }) => k.label)).toEqual(['Key A', 'Key B'])
    await c.customerA.get(`/v1/triage/ai-keys?projectId=${project()}`).expect(403)
    await c.tester.get(`/v1/triage/ai-keys?projectId=${project()}`).expect(404)
  })

  it('starting with a key makes it the chosen key first; a key that is not theirs starts nothing', async () => {
    ai.reset()
    const lone = await file(INCOMPLETE)
    await c.admin.post('/v1/triage/start', { projectId: project(), keyId: 'key-zzz' }).expect(422)
    expect(ai.chosenId).toBe('key-a')
    expect(await stateOf(lone)).toMatchObject({ state: 'none' })

    const res = await c.admin
      .post('/v1/triage/start', { projectId: project(), keyId: 'key-b' })
      .expect(202)
    expect(res.body.data.started).toBeGreaterThanOrEqual(1)
    expect(ai.chosenId).toBe('key-b')
  })
})
