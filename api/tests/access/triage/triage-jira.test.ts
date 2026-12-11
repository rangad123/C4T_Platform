import http from 'node:http'
import os from 'node:os'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { FileScope } from '@prisma/client'
import { prisma } from '../../../src/lib/prisma.js'
import { setOutboundCheckForTests } from '../../../src/lib/outbound.js'
import {
  attachReport,
  createIssueForReport,
  withProjectLock,
} from '../../../src/modules/triage/triage.service.js'
import { resetDatabase, seedWorld, type World } from '../../helpers/fixtures.js'
import { Client } from '../../helpers/client.js'
import { makeBug, makeManagerOfA, makeRecommendation } from '../../helpers/triage-fixtures.js'

/**
 * Jira from a triage issue (PHASE_4_DESIGN §2), against a local fake Jira on
 * 127.0.0.1:4675. Nothing here talks to a real Jira.
 *
 * Proves: create sends the reproduction and evidence links and nothing
 * personal or unaccepted; the key lands on every live member; refusals (already
 * in Jira, members with their own keys, a concurrent create, no connection,
 * testers and other organisations); link checks the key on the connection's own
 * site and project; check stores the remote status, records resolved/reopened
 * once, never moves a status and honours the cooldown; a lazy check runs on a
 * manager's read; the bug-page export links to a sibling's issue; and the
 * outbound host check still applies.
 */

const TOKEN = 'atl-triage-token-SECRET-77aa'
const EMAIL = 'jira-bot@example.com'
const CANARY_401 = 'JIRA-401-CANARY-do-not-store'
const PORT = 4675

interface Seen {
  method: string
  url: string
  body: { fields?: Record<string, unknown> } | null
}

const seen: Seen[] = []
let issueCounter = 0
let rejectPriority = false
/** Holds the create answer this long (concurrency test). */
let createDelayMs = 0
/** Issues the fake knows, by key. */
const remote = new Map<
  string,
  { project: string; name: string; category: string; resolutiondate: string | null }
>()
let refuseAuth = false

const fake = http.createServer((req, res) => {
  const chunks: Buffer[] = []
  req.on('data', (c: Buffer) => chunks.push(c))
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8')
    const body = raw ? (JSON.parse(raw) as Seen['body']) : null
    seen.push({ method: req.method!, url: req.url!, body })
    const send = (status: number, json: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(json))
    }
    const expected = `Basic ${Buffer.from(`${EMAIL}:${TOKEN}`).toString('base64')}`
    if (refuseAuth || req.headers.authorization !== expected) {
      return send(401, { errorMessages: [CANARY_401, `echo ${req.headers.authorization}`] })
    }
    if (req.method === 'GET' && req.url === '/rest/api/2/project/QA')
      return send(200, { key: 'QA' })
    if (req.method === 'POST' && req.url === '/rest/api/2/issue') {
      if (rejectPriority && body?.fields?.priority)
        return send(400, { errors: { priority: 'Field cannot be set' } })
      issueCounter += 1
      const key = `QA-${issueCounter}`
      remote.set(key, { project: 'QA', name: 'To Do', category: 'new', resolutiondate: null })
      setTimeout(() => send(201, { id: String(20_000 + issueCounter), key }), createDelayMs)
      return
    }
    const m =
      /^\/rest\/api\/2\/issue\/([A-Z0-9_-]+)\?fields=status,resolution,resolutiondate,project$/.exec(
        req.url ?? '',
      )
    if (req.method === 'GET' && m) {
      const issue = remote.get(m[1]!)
      if (!issue) return send(404, { errorMessages: ['Issue does not exist'] })
      return send(200, {
        key: m[1],
        fields: {
          project: { key: issue.project },
          status: { name: issue.name, statusCategory: { key: issue.category } },
          resolution: issue.category === 'done' ? { name: 'Fixed' } : null,
          resolutiondate: issue.resolutiondate,
        },
      })
    }
    send(404, {})
  })
})

let world: World
let pm: { id: string; email: string }
let admin: Client
let pmc: Client
let owner: Client
let member: Client
let otherOrg: Client
let tester: Client
const site = `http://127.0.0.1:${PORT}`

/** An issue on A (or B) with `n` fresh reports, earliest first. */
async function issueWith(n: number, project: 'A' | 'B' = 'A') {
  const bugs = []
  for (let i = 0; i < n; i++) bugs.push(await makeBug(world, { project }))
  const first = bugs[0]!
  const { issueId } = await withProjectLock(first.projectId, (tx) =>
    createIssueForReport(tx, first.id, { source: 'SYSTEM' }),
  )
  for (const b of bugs.slice(1))
    await withProjectLock(b.projectId, (tx) =>
      attachReport(tx, b.id, issueId, { source: 'SYSTEM' }),
    )
  return { issueId, bugs }
}

const exportIssue = (c: Client, id: string) => c.post(`/v1/bug-tracker/triage-issues/${id}/export`)
const linkIssue = (c: Client, id: string, key: string) =>
  c.post(`/v1/bug-tracker/triage-issues/${id}/link`, { key })
const checkIssue = (c: Client, id: string) => c.post(`/v1/bug-tracker/triage-issues/${id}/check`)
const posts = () => seen.filter((s) => s.method === 'POST')
const jiraRows = (bugIds: string[]) =>
  prisma.bugExternalIssue.findMany({
    where: { bugId: { in: bugIds } },
    orderBy: { createdAt: 'asc' },
  })
const externalDecisions = (issueId: string) =>
  prisma.triageDecision.findMany({
    where: { issueId, action: 'EXTERNAL_ISSUE' },
    orderBy: { createdAt: 'asc' },
  })
/** Lets the next check fetch again (past the 5 min cooldown). */
const ageChecks = (key: string) =>
  prisma.bugExternalIssue.updateMany({
    where: { key },
    data: { checkedAt: new Date(Date.now() - 7 * 3600_000) },
  })

beforeAll(async () => {
  await new Promise<void>((resolve) => fake.listen(PORT, '127.0.0.1', resolve))
  await resetDatabase()
  world = await seedWorld()
  pm = await makeManagerOfA(world)
  ;[admin, pmc, owner, member, otherOrg, tester] = await Promise.all([
    Client.signIn(world.admin.email),
    Client.signIn(pm.email),
    Client.signIn(world.customerA.email),
    Client.signIn(world.customerAMember.email),
    Client.signIn(world.customerB.email),
    Client.signIn(world.testerActive.email),
  ])
  setOutboundCheckForTests(true)
  const saved = await owner.put(`/v1/bug-tracker/organisations/${world.orgA.id}`, {
    siteUrl: site,
    accountEmail: EMAIL,
    projectKey: 'QA',
    issueType: 'Bug',
    apiToken: TOKEN,
  })
  expect(saved.status).toBe(200)
})

beforeEach(() => {
  setOutboundCheckForTests(true)
  rejectPriority = false
  createDelayMs = 0
  refuseAuth = false
})

afterAll(async () => {
  setOutboundCheckForTests(false)
  await new Promise<void>((resolve) => fake.close(() => resolve()))
})

describe('create a Jira issue from a triage issue', () => {
  let issueId: string
  let bugs: Awaited<ReturnType<typeof issueWith>>['bugs']

  beforeAll(async () => {
    ;({ issueId, bugs } = await issueWith(3))
    const [a, b, c] = bugs
    await prisma.bug.update({
      where: { id: a!.id },
      data: {
        preCondition: 'Signed in as a buyer',
        stepsToReproduce: '1. Add to cart 2. Pay with UPI',
        expectedResult: 'Order confirmed',
        actualResult: 'Spinner forever',
        browser: 'Chrome 120',
        osName: 'Android',
        osVersion: '14',
      },
    })
    await prisma.bug.update({ where: { id: b!.id }, data: { browser: 'Firefox 121' } })
    // A deleted member is not a live member: no key, no line.
    await prisma.bug.update({ where: { id: c!.id }, data: { deletedAt: new Date() } })
    const file = await prisma.fileObject.create({
      data: {
        scope: FileScope.BUG_ATTACHMENT,
        storageKey: 'test/triage-jira/screen.png',
        driver: 'local',
        originalName: 'screen.png',
        mimeType: 'image/png',
        sizeBytes: 10,
        uploadedById: world.testerActive.id,
        isComplete: true,
      },
    })
    await prisma.bugAttachment.create({ data: { bugId: b!.id, fileId: file.id } })
    // Personal remarks and internal notes live in comments: never sent.
    await prisma.bugComment.create({
      data: { bugId: a!.id, authorId: world.testerActive.id, body: 'COMMENT-CANARY call me' },
    })
    await prisma.bugComment.create({
      data: { bugId: a!.id, authorId: world.admin.id, body: 'INTERNAL-CANARY', isInternal: true },
    })
    // AI text nobody accepted: never sent. One accepted summary: sent.
    await makeRecommendation(issueId, world.projectA.id, 'ROOT_CAUSE', {
      hypothesis: 'PROPOSED-CAUSE-CANARY',
    })
    const accepted = await makeRecommendation(issueId, world.projectA.id, 'SUMMARY', {
      text: 'Accepted summary: UPI payments hang',
    })
    const ok = await pmc.post(`/v1/triage/issues/${issueId}/decisions`, {
      action: 'ACCEPT_RECOMMENDATION',
      recommendationId: accepted.id,
    })
    expect(ok.status).toBe(200)
    await makeRecommendation(issueId, world.projectA.id, 'SUMMARY', {
      text: 'PROPOSED-SUMMARY-CANARY',
    })
    await prisma.triageIssue.update({
      where: { id: issueId },
      data: { priority: 'P0', title: 'UPI checkout hangs' },
    })
  })

  it('a tester, another organisation and the anonymous get 404; nothing reaches Jira', async () => {
    seen.length = 0
    expect((await exportIssue(tester, issueId)).status).toBe(404)
    expect((await exportIssue(otherOrg, issueId)).status).toBe(404)
    expect((await linkIssue(tester, issueId, 'QA-1')).status).toBe(404)
    expect((await linkIssue(otherOrg, issueId, 'QA-1')).status).toBe(404)
    expect((await checkIssue(tester, issueId)).status).toBe(404)
    expect((await checkIssue(otherOrg, issueId)).status).toBe(404)
    expect(seen).toHaveLength(0)
  })

  it('sends the reproduction and evidence links, and nothing personal or unaccepted', async () => {
    seen.length = 0
    const res = await pmc.post(`/v1/bug-tracker/triage-issues/${issueId}/export`)
    expect(res.status).toBe(201)
    expect(posts()).toHaveLength(1)
    const fields = posts()[0]!.body!.fields!
    const issue = await prisma.triageIssue.findUniqueOrThrow({ where: { id: issueId } })
    expect(fields.summary).toBe(`[${issue.reference}] UPI checkout hangs`)
    expect(fields.project).toEqual({ key: 'QA' })
    expect(fields.issuetype).toEqual({ name: 'Bug' })
    expect(fields.priority).toEqual({ name: 'Highest' })
    const d = String(fields.description)
    expect(d).toContain('*Summary*\nAccepted summary: UPI payments hang')
    expect(d).toContain('*Pre-condition*\nSigned in as a buyer')
    expect(d).toContain('*Steps to reproduce*\n1. Add to cart 2. Pay with UPI')
    expect(d).toContain('*Expected result*\nOrder confirmed')
    expect(d).toContain('*Actual result*\nSpinner forever')
    expect(d).toContain('OS: Android 14; Browser: Chrome 120')
    expect(d).toContain('Browser: Firefox 121')
    expect(d).toContain(
      `- ${bugs[0]!.reference}: ${bugs[0]!.title} (http://localhost:3000/app/bugs/${bugs[0]!.id})`,
    )
    expect(d).toContain(`- ${bugs[1]!.reference}:`)
    expect(d).not.toContain(bugs[2]!.reference)
    expect(d).toContain('[screen.png|')
    expect(d).toContain('links expire after')
    expect(d).toContain(
      `Triage issue ${issue.reference}: http://localhost:3000/app/triage/${issueId}`,
    )

    const text = JSON.stringify(fields)
    for (const banned of [
      'PROPOSED-SUMMARY-CANARY',
      'PROPOSED-CAUSE-CANARY',
      'COMMENT-CANARY',
      'INTERNAL-CANARY',
      'TActive',
      world.testerActive.email,
      'Likely cause',
    ]) {
      expect(text, banned).not.toContain(banned)
    }
  })

  it('an accepted root cause is sent as the likely cause', async () => {
    const { issueId: id } = await issueWith(1)
    const rec = await makeRecommendation(id, world.projectA.id, 'ROOT_CAUSE', {
      hypothesis: 'Gateway timeout is 2 s',
    })
    await pmc.post(`/v1/triage/issues/${id}/decisions`, {
      action: 'ACCEPT_RECOMMENDATION',
      recommendationId: rec.id,
    })
    seen.length = 0
    expect((await exportIssue(pmc, id)).status).toBe(201)
    expect(String(posts()[0]!.body!.fields!.description)).toContain(
      '*Likely cause*\nGateway timeout is 2 s',
    )
  })

  it('writes the key on every live member and records one EXTERNAL_ISSUE decision', async () => {
    const rows = await jiraRows(bugs.map((b) => b.id))
    expect(rows.map((r) => [r.bugId, r.status, r.key])).toEqual([
      [bugs[0]!.id, 'EXPORTED', 'QA-1'],
      [bugs[1]!.id, 'EXPORTED', 'QA-1'],
    ])
    expect(rows.every((r) => r.url === `${site}/browse/QA-1`)).toBe(true)
    const decisions = await externalDecisions(issueId)
    expect(decisions).toHaveLength(1)
    expect(decisions[0]).toMatchObject({
      source: 'HUMAN',
      actorId: pm.id,
      toValue: { provider: 'JIRA_CLOUD', key: 'QA-1', event: 'created' },
    })
  })

  it('a second create is refused with the key, and Jira sees nothing', async () => {
    seen.length = 0
    const again = await exportIssue(admin, issueId)
    expect(again.status).toBe(409)
    expect(again.body.error.message).toBe('This issue is already in Jira as QA-1.')
    expect(seen).toHaveLength(0)
  })

  it('drops priority when the Jira project does not take it', async () => {
    const { issueId: id } = await issueWith(1)
    rejectPriority = true
    seen.length = 0
    expect((await exportIssue(pmc, id)).status).toBe(201)
    expect(posts()).toHaveLength(2)
    expect(posts()[1]!.body!.fields!.priority).toBeUndefined()
  })
})

describe('create: refusals and who may', () => {
  it('members exported separately before grouping: refused, with their keys', async () => {
    const { issueId, bugs } = await issueWith(2)
    // Each bug exported on its own before they were grouped.
    for (const b of bugs) {
      await prisma.bugExternalIssue.create({
        data: {
          bugId: b.id,
          provider: 'JIRA_CLOUD',
          status: 'EXPORTED',
          key: `QA-${900 + bugs.indexOf(b)}`,
        },
      })
    }
    seen.length = 0
    const res = await exportIssue(pmc, issueId)
    expect(res.status).toBe(409)
    expect(res.body.error.message).toBe(
      'Reports in this issue are already in Jira as QA-900, QA-901. Link one of them instead.',
    )
    expect(seen).toHaveLength(0)
  })

  it('two creates at once: one 201, one 409, and Jira sees a single create', async () => {
    const { issueId } = await issueWith(2)
    createDelayMs = 400
    seen.length = 0
    const [a, b] = await Promise.all([exportIssue(pmc, issueId), exportIssue(admin, issueId)])
    expect([a.status, b.status].sort()).toEqual([201, 409])
    expect([a, b].find((r) => r.status === 409)!.body.error.message).toBe(
      'This bug is being exported right now',
    )
    expect(posts()).toHaveLength(1)
  })

  it('no connection: 400 with the existing sentence', async () => {
    const { issueId } = await issueWith(1, 'B')
    const res = await exportIssue(admin, issueId)
    expect(res.status).toBe(400)
    expect(res.body.error.message).toBe('This organisation has no Jira connection yet')
    expect((await checkIssue(admin, issueId)).status).toBe(400)
  })

  it('the customer of the issue’s organisation may create, as with bug export', async () => {
    const { issueId } = await issueWith(1)
    const view = await member.get(`/v1/triage/issues/${issueId}`)
    expect(view.body.data.jira).toMatchObject({ connected: true, canExport: true, keys: [] })
    const res = await member.post(`/v1/bug-tracker/triage-issues/${issueId}/export`)
    expect(res.status).toBe(201)
    expect(res.body.data.jira.keys).toHaveLength(1)
    expect(res.body.data.externalIssues).toHaveLength(1)
  })
})

describe('link an existing Jira issue', () => {
  it('an unknown key and a key in another project are refused', async () => {
    const { issueId, bugs } = await issueWith(1)
    remote.set('OPS-4', { project: 'OPS', name: 'Open', category: 'new', resolutiondate: null })
    const unknown = await linkIssue(pmc, issueId, 'QA-404')
    expect(unknown.status).toBe(400)
    expect(unknown.body.error.message).toBe(
      'Jira has no issue QA-404 that this connection can see.',
    )
    const other = await linkIssue(pmc, issueId, 'OPS-4')
    expect(other.status).toBe(400)
    expect(other.body.error.message).toBe(
      'OPS-4 is in project OPS, but this connection files into QA.',
    )
    expect(await jiraRows(bugs.map((b) => b.id))).toEqual([])
    expect((await linkIssue(pmc, issueId, 'not a key')).status).toBe(422)
  })

  it('puts the key on members without one, leaves a different key alone, stores the status', async () => {
    const { issueId, bugs } = await issueWith(3)
    remote.set('QA-500', {
      project: 'QA',
      name: 'In Review',
      category: 'indeterminate',
      resolutiondate: null,
    })
    await prisma.bugExternalIssue.create({
      data: {
        bugId: bugs[2]!.id,
        provider: 'JIRA_CLOUD',
        status: 'EXPORTED',
        key: 'QA-777',
        url: `${site}/browse/QA-777`,
      },
    })
    seen.length = 0
    const res = await linkIssue(member, issueId, 'qa-500')
    expect(res.status).toBe(200)
    expect(posts()).toHaveLength(0)
    const rows = await jiraRows(bugs.map((b) => b.id))
    const byBug = new Map(rows.map((r) => [r.bugId, r]))
    expect(byBug.get(bugs[0]!.id)).toMatchObject({
      key: 'QA-500',
      remoteStatus: 'In Review',
      remoteCategory: 'indeterminate',
    })
    expect(byBug.get(bugs[1]!.id)).toMatchObject({ key: 'QA-500', status: 'EXPORTED' })
    expect(byBug.get(bugs[2]!.id)).toMatchObject({ key: 'QA-777', remoteStatus: null })
    expect(res.body.data.jira.keys.sort()).toEqual(['QA-500', 'QA-777'])
    const [d] = await externalDecisions(issueId)
    expect(d).toMatchObject({
      source: 'HUMAN',
      toValue: { key: 'QA-500', event: 'linked', remoteStatus: 'In Review' },
    })
  })
})

describe('check (read status only)', () => {
  let issueId: string
  let bugs: Awaited<ReturnType<typeof issueWith>>['bugs']
  let key: string

  beforeAll(async () => {
    ;({ issueId, bugs } = await issueWith(2))
    await prisma.triageIssue.update({ where: { id: issueId }, data: { status: 'CONFIRMED' } })
    await prisma.bug.updateMany({
      where: { id: { in: bugs.map((b) => b.id) } },
      data: { status: 'CONFIRMED' },
    })
    const res = await exportIssue(pmc, issueId)
    expect(res.status).toBe(201)
    key = res.body.data.jira.keys[0]
  })

  it('done is stored, "resolved" is recorded once, and no status moves', async () => {
    remote.set(key, {
      project: 'QA',
      name: 'Done',
      category: 'done',
      resolutiondate: '2026-12-03T10:00:00.000+0000',
    })
    // A customer may refresh (triage.read).
    const res = await checkIssue(owner, issueId)
    expect(res.status).toBe(200)
    expect(res.body.data.externalIssues[0]).toMatchObject({
      remoteStatus: 'Done',
      remoteCategory: 'done',
      checkError: null,
    })
    expect(res.body.data.jira.hint).toBe('jiraDone')
    const rows = await jiraRows(bugs.map((b) => b.id))
    expect(
      rows.every(
        (r) =>
          r.remoteCategory === 'done' &&
          r.remoteResolvedAt?.toISOString() === '2026-12-03T10:00:00.000Z',
      ),
    ).toBe(true)

    await ageChecks(key)
    expect((await checkIssue(owner, issueId)).status).toBe(200)
    const events = (await externalDecisions(issueId)).map(
      (d) => (d.toValue as { event: string }).event,
    )
    expect(events).toEqual(['created', 'resolved'])
    const resolved = (await externalDecisions(issueId))[1]!
    expect(resolved).toMatchObject({
      source: 'SYSTEM',
      actorId: null,
      toValue: { key, remoteStatus: 'Done' },
    })

    // Nothing automatic: the issue and its reports keep their statuses.
    expect((await prisma.triageIssue.findUniqueOrThrow({ where: { id: issueId } })).status).toBe(
      'CONFIRMED',
    )
    const statuses = await prisma.bug.findMany({
      where: { id: { in: bugs.map((b) => b.id) } },
      select: { status: true },
    })
    expect(statuses.map((s) => s.status)).toEqual(['CONFIRMED', 'CONFIRMED'])
  })

  it('a check within 5 minutes makes no request and returns the stored values', async () => {
    seen.length = 0
    const res = await checkIssue(pmc, issueId)
    expect(res.status).toBe(200)
    expect(seen).toHaveLength(0)
    expect(res.body.data.externalIssues[0].remoteStatus).toBe('Done')
  })

  it('back to an open category records "reopened" and still moves nothing', async () => {
    remote.set(key, {
      project: 'QA',
      name: 'Reopened',
      category: 'indeterminate',
      resolutiondate: null,
    })
    await prisma.triageIssue.update({ where: { id: issueId }, data: { status: 'FIXED' } })
    await ageChecks(key)
    const res = await checkIssue(pmc, issueId)
    expect(res.body.data.jira.hint).toBe('jiraOpen')
    const events = (await externalDecisions(issueId)).map(
      (d) => (d.toValue as { event: string }).event,
    )
    expect(events).toEqual(['created', 'resolved', 'reopened'])
    expect((await prisma.triageIssue.findUniqueOrThrow({ where: { id: issueId } })).status).toBe(
      'FIXED',
    )
  })

  it('a report that joins later gets the issue’s key on the next check', async () => {
    const late = await makeBug(world)
    await withProjectLock(late.projectId, (tx) =>
      attachReport(tx, late.id, issueId, { source: 'SYSTEM' }),
    )
    await ageChecks(key)
    await checkIssue(pmc, issueId)
    const [row] = await jiraRows([late.id])
    expect(row).toMatchObject({ key, status: 'EXPORTED', remoteStatus: 'Reopened' })
  })

  it('Jira 401: our sentence is stored, never the token or Jira’s body', async () => {
    refuseAuth = true
    await ageChecks(key)
    const res = await checkIssue(pmc, issueId)
    expect(res.status).toBe(200)
    expect(res.body.data.externalIssues[0].checkError).toBe(
      'Jira refused the account email or API token',
    )
    const rows = await jiraRows(bugs.map((b) => b.id))
    for (const text of [
      JSON.stringify(res.body),
      JSON.stringify(rows),
      JSON.stringify(await externalDecisions(issueId)),
    ]) {
      expect(text).not.toContain(CANARY_401)
      expect(text).not.toContain(TOKEN)
      expect(text).not.toContain('Basic ')
    }
    // The last known status stays.
    expect(rows[0]!.remoteStatus).toBe('Reopened')
  })

  it('a manager opening the issue starts a background check when the last one is over 6 h old', async () => {
    remote.set(key, { project: 'QA', name: 'Done', category: 'done', resolutiondate: null })
    await ageChecks(key)
    seen.length = 0
    expect((await pmc.get(`/v1/triage/issues/${issueId}`)).status).toBe(200)
    for (let i = 0; i < 50 && !seen.some((s) => s.method === 'GET'); i++)
      await new Promise((r) => setTimeout(r, 100))
    expect(
      seen.filter((s) => s.method === 'GET' && s.url.startsWith(`/rest/api/2/issue/${key}`)),
    ).toHaveLength(1)
    for (let i = 0; i < 50; i++) {
      const [row] = await jiraRows([bugs[0]!.id])
      if (row?.remoteStatus === 'Done') break
      await new Promise((r) => setTimeout(r, 100))
    }
    // Fresh now: a second read starts nothing.
    seen.length = 0
    await pmc.get(`/v1/triage/issues/${issueId}`)
    await new Promise((r) => setTimeout(r, 300))
    expect(seen).toHaveLength(0)
  })
})

describe('the bug-page export does not create a duplicate', () => {
  it('a member whose sibling is in Jira gets the sibling’s key, with no Jira call', async () => {
    const { issueId, bugs } = await issueWith(1)
    expect((await exportIssue(pmc, issueId)).status).toBe(201)
    const key = (await jiraRows([bugs[0]!.id]))[0]!.key
    const late = await makeBug(world)
    await withProjectLock(late.projectId, (tx) =>
      attachReport(tx, late.id, issueId, { source: 'SYSTEM' }),
    )
    seen.length = 0
    const res = await owner.post(`/v1/bug-tracker/bugs/${late.id}/export`)
    expect(res.status).toBe(201)
    expect(res.body.data).toMatchObject({ status: 'EXPORTED', key, url: `${site}/browse/${key}` })
    expect(seen).toHaveLength(0)
    // A bug outside triage still exports as before.
    const lone = await makeBug(world)
    expect((await owner.post(`/v1/bug-tracker/bugs/${lone.id}/export`)).status).toBe(201)
    expect(posts()).toHaveLength(1)
  })
})

describe('outbound safety (the real check, override off)', () => {
  it('a site that now resolves to a local address is refused, and Jira sees nothing', async () => {
    const { issueId, bugs } = await issueWith(1)
    await prisma.bugTrackerConnection.update({
      where: { organisationId: world.orgA.id },
      data: { siteUrl: `https://${os.hostname()}:${PORT}` },
    })
    try {
      setOutboundCheckForTests(false)
      seen.length = 0
      const res = await exportIssue(pmc, issueId)
      expect(res.status).toBe(400)
      expect(res.body.error.message).toMatch(/private or local/)
      expect((await linkIssue(pmc, issueId, 'QA-1')).body.error.message).toMatch(/private or local/)
      expect(seen).toHaveLength(0)
      expect((await jiraRows(bugs.map((b) => b.id)))[0]).toMatchObject({ status: 'FAILED' })
    } finally {
      await prisma.bugTrackerConnection.update({
        where: { organisationId: world.orgA.id },
        data: { siteUrl: site },
      })
    }
  })
})
