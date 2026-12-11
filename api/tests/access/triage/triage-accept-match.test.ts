import { beforeAll, describe, expect, it } from 'vitest'
import { prisma } from '../../../src/lib/prisma.js'
import {
  attachReport,
  createIssueForReport,
  withProjectLock,
} from '../../../src/modules/triage/triage.service.js'
import { resetDatabase, seedWorld, type World } from '../../helpers/fixtures.js'
import { Client } from '../../helpers/client.js'
import { makeBug, makeManagerOfA } from '../../helpers/triage-fixtures.js'

/**
 * Accepting a suggested match brings the two reports together without breaking up an existing group (P5 fix).
 * Found in the Phase 5 acceptance chain: an AI match on a lone new report pointing at a report that already sits
 * with its duplicates, accepted on the new report's page, pulled that report OUT of its group, so two exact
 * duplicates ended up in different issues.
 */

let w: World
let pm: Client

async function issueOf(bugId: string) {
  return (await prisma.triageIssueReport.findUniqueOrThrow({ where: { bugId } })).issueId
}
/** An issue on A holding `n` new reports. */
async function group(n: number) {
  const bugs: Awaited<ReturnType<typeof makeBug>>[] = []
  for (let i = 0; i < n; i++) bugs.push(await makeBug(w))
  const { issueId } = await withProjectLock(bugs[0]!.projectId, (tx) =>
    createIssueForReport(tx, bugs[0]!.id, { source: 'SYSTEM' }),
  )
  for (const b of bugs.slice(1))
    await withProjectLock(b.projectId, (tx) =>
      attachReport(tx, b.id, issueId, { source: 'SYSTEM' }),
    )
  return { issueId, bugs: bugs.map((b) => b.id) }
}
const proposal = (bugId: string, candidateBugId: string) =>
  prisma.triageMatch.create({
    data: {
      projectId: w.projectA.id,
      bugId,
      candidateBugId,
      kind: 'LIKELY_DUPLICATE',
      method: 'AI',
      confidence: 70,
      signals: [],
      explanation: 'Same symptom.',
    },
  })
const accept = (issueId: string, matchId: string) =>
  pm.post(`/v1/triage/issues/${issueId}/decisions`, { action: 'ACCEPT_MATCH', matchId })

beforeAll(async () => {
  await resetDatabase()
  w = await seedWorld()
  pm = await Client.signIn((await makeManagerOfA(w)).email)
}, 60_000)

describe('ACCEPT_MATCH keeps groups whole', () => {
  it("accepted on a lone report's issue, that report joins the other report's group (which stays whole)", async () => {
    const x = await group(2)
    const y = await group(1)
    const m = await proposal(y.bugs[0]!, x.bugs[0]!)
    const res = await accept(y.issueId, m.id)
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(await Promise.all([...x.bugs, ...y.bugs].map(issueOf))).toEqual([
      x.issueId,
      x.issueId,
      x.issueId,
    ])
    const left = await prisma.triageIssue.findUniqueOrThrow({ where: { id: y.issueId } })
    expect([left.status, left.mergedIntoId]).toEqual(['MERGED', x.issueId])
    expect((await prisma.triageMatch.findUniqueOrThrow({ where: { id: m.id } })).state).toBe(
      'ACCEPTED',
    )
  })

  it("accepted on the group's issue, the lone report joins it (unchanged behaviour)", async () => {
    const x = await group(2)
    const y = await group(1)
    const m = await proposal(y.bugs[0]!, x.bugs[0]!)
    expect((await accept(x.issueId, m.id)).status).toBe(200)
    expect(await issueOf(y.bugs[0]!)).toBe(x.issueId)
  })

  it('two groups are never split by a match: 409 with the sentence, nothing moves, the match stays open', async () => {
    const x = await group(2)
    const y = await group(2)
    const m = await proposal(y.bugs[0]!, x.bugs[0]!)
    const res = await accept(y.issueId, m.id)
    expect(res.status).toBe(409)
    expect(res.body.error.message).toBe(
      'Both reports already sit with other reports. Merge the two issues instead.',
    )
    expect(await Promise.all([...x.bugs, ...y.bugs].map(issueOf))).toEqual([
      x.issueId,
      x.issueId,
      y.issueId,
      y.issueId,
    ])
    expect((await prisma.triageMatch.findUniqueOrThrow({ where: { id: m.id } })).state).toBe(
      'PROPOSED',
    )
  })
})
