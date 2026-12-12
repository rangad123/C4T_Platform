import { beforeAll, describe, expect, it } from 'vitest'
import {
  BugSeverity,
  OrganisationStatus,
  ProjectStatus,
  Role,
  UserStatus,
  type TriagePriority,
} from '@prisma/client'
import { prisma } from '../../../src/lib/prisma.js'
import { hashPassword } from '../../../src/lib/password.js'
import {
  createIssueForReport,
  withProjectLock,
} from '../../../src/modules/triage/triage.service.js'
import { PASSWORD, resetDatabase, seedWorld, type World } from '../../helpers/fixtures.js'
import { Client } from '../../helpers/client.js'
import { makeManagerOfA } from '../../helpers/triage-fixtures.js'

/**
 * "Seen in other projects" (PHASE_4_DESIGN §1.3) through GET /v1/triage/issues/:id.
 * Tier A: named rows only inside one organisation, only for a reader of both projects.
 * Tier B: anonymised counts for platform staff only, keyed on the signature, under the group sizes
 * (>= 3 other organisations and >= 5 other issues; outcomes from >= 5 decided issues).
 * Fixture strings are unique tokens so the leak check can look for them.
 */

let world: World
let pmBoth: { id: string; email: string }
let pmAOnly: { id: string; email: string }
let projectA2: { id: string; buildId: string }
let n = 0

const tok = (label: string) => `${label}ZQ${++n}X`

async function makeUser(prefix: string, role: Role) {
  return prisma.user.create({
    data: {
      email: `${prefix}-${Date.now()}-${++n}@test.local`,
      role,
      status: UserStatus.ACTIVE,
      emailVerifiedAt: new Date(),
      firstName: tok('First'),
      passwordHash: await hashPassword(PASSWORD),
    },
    select: { id: true, email: true },
  })
}

async function makeProject(organisationId: string, title = tok('ProjectTitle')) {
  const owner = await makeUser('owner', Role.CUSTOMER)
  const p = await prisma.project.create({
    data: {
      reference: tok('C4T-REF'),
      organisationId,
      createdById: owner.id,
      title,
      status: ProjectStatus.IN_PROGRESS,
      builds: { create: { name: 'Original build', isDefault: true } },
    },
    select: { id: true, builds: { select: { id: true } } },
  })
  return { id: p.id, buildId: p.builds[0]!.id }
}

/** A new organisation with one project, its own reporter and unique tokens everywhere. */
async function makeOrg() {
  const org = await prisma.organisation.create({
    data: {
      name: tok('OrgName'),
      slug: tok('org').toLowerCase(),
      status: OrganisationStatus.ACTIVE,
    },
    select: { id: true },
  })
  return { orgId: org.id, project: await makeProject(org.id) }
}

interface Facts {
  signature?: string | null
  endpoint?: string
  frame?: string
  title?: string
}

/** One issue holding one report with the given profile facts, created the way the pipeline does it. */
async function issueIn(project: { id: string; buildId: string }, f: Facts, reporterId?: string) {
  const reporter = reporterId ?? (await makeUser('reporter', Role.TESTER)).id
  const bug = await prisma.bug.create({
    data: {
      reference: tok('BUG-REF'),
      projectId: project.id,
      buildId: project.buildId,
      reportedById: reporter,
      title: f.title ?? tok('BugTitle'),
      description: tok('BugText'),
      stepsToReproduce: tok('Steps'),
      severity: BugSeverity.MEDIUM,
    },
    select: { id: true, reference: true, title: true, description: true },
  })
  await prisma.triageReportProfile.create({
    data: {
      bugId: bug.id,
      projectId: project.id,
      version: 1,
      contentHash: `h-${bug.id}`,
      errorSignature: f.signature ?? null,
      urls: [],
      endpoints: [f.endpoint ?? tok('GET /api/endpoint')],
      stackFrames: [f.frame ?? tok('frame.ts')],
      components: [],
      environment: {},
      evidence: [],
      missingInfo: [],
    },
  })
  const { issueId } = await withProjectLock(project.id, (tx) =>
    createIssueForReport(tx, bug.id, { source: 'SYSTEM' }),
  )
  const issue = await prisma.triageIssue.findUniqueOrThrow({
    where: { id: issueId },
    select: { reference: true },
  })
  return { issueId, reference: issue.reference, bug }
}

async function elsewhere(email: string, issueId: string) {
  const c = await Client.signIn(email)
  const res = await c.get(`/v1/triage/issues/${issueId}`)
  expect(res.status, email).toBe(200)
  return { body: res.body.data, elsewhere: res.body.data.elsewhere }
}

const projectA = () => ({ id: world.projectA.id, buildId: world.projectA.buildId })
const projectB = () => ({ id: world.projectB.id, buildId: world.projectB.buildId })

beforeAll(async () => {
  await resetDatabase()
  world = await seedWorld()
  pmAOnly = await makeManagerOfA(world)
  projectA2 = await makeProject(world.orgA.id, tok('SecondProjectA'))
  pmBoth = await makeManagerOfA(world)
  await prisma.managerAssignment.create({ data: { managerId: pmBoth.id, projectId: projectA2.id } })
})

describe('tier A: the same organisation, named', () => {
  const sig = 'TypeError: cannot read total of undefined'
  let mine: Awaited<ReturnType<typeof issueIn>>
  let sameSig: Awaited<ReturnType<typeof issueIn>>
  let sameEndpoint: Awaited<ReturnType<typeof issueIn>>
  let orgB: Awaited<ReturnType<typeof issueIn>>
  let deleted: Awaited<ReturnType<typeof issueIn>>
  let merged: Awaited<ReturnType<typeof issueIn>>

  beforeAll(async () => {
    mine = await issueIn(
      projectA(),
      { signature: sig, endpoint: 'POST /api/pay', frame: 'pay.ts:10', title: 'Pay button dead' },
      world.testerActive.id,
    )
    sameSig = await issueIn(projectA2, { signature: sig })
    sameEndpoint = await issueIn(projectA2, { signature: null, endpoint: 'POST /api/pay' })
    await issueIn(projectA2, { signature: null, title: 'Pay button dead' }) // equal title only: never a row
    deleted = await issueIn(projectA2, { signature: sig })
    await prisma.bug.update({ where: { id: deleted.bug.id }, data: { deletedAt: new Date() } })
    merged = await issueIn(projectA2, { signature: sig })
    await prisma.triageIssue.update({ where: { id: merged.issueId }, data: { status: 'MERGED' } })
    // Another organisation with an identical signature, endpoint and frame.
    orgB = await issueIn(
      projectB(),
      { signature: sig, endpoint: 'POST /api/pay', frame: 'pay.ts:10' },
      world.testerOther.id,
    )
  })

  it('readers of both projects see the row with the matching signal in words, nothing else', async () => {
    for (const email of [
      pmBoth.email,
      world.customerA.email,
      world.customerAMember.email,
      world.admin.email,
    ]) {
      const { elsewhere: e } = await elsewhere(email, mine.issueId)
      const rows = e.sameOrganisation as {
        issueId: string
        signals: string[]
        reference: string
        projectTitle: string
      }[]
      expect(rows.map((r) => r.issueId).sort(), email).toEqual(
        [sameSig.issueId, sameEndpoint.issueId].sort(),
      )
      expect(rows.find((r) => r.issueId === sameSig.issueId)!.signals).toEqual(['errorSignature'])
      expect(rows.find((r) => r.issueId === sameEndpoint.issueId)!.signals).toEqual(['endpoint'])
      expect(Object.keys(rows[0]!).sort()).toEqual([
        'issueId',
        'projectId',
        'projectTitle',
        'reference',
        'signals',
        'status',
        'title',
      ])
    }
  })

  it('does not list an issue that only shares the same bare HTTP status', async () => {
    const bare = 'http 500 internal server error'
    const mineBare = await issueIn(projectA(), { signature: bare }, world.testerActive.id)
    await issueIn(projectA2, { signature: bare })
    const { elsewhere: e } = await elsewhere(pmBoth.email, mineBare.issueId)
    expect(e.sameOrganisation).toEqual([])
  })

  it('a reader of only one project sees no row from the other', async () => {
    const { elsewhere: e } = await elsewhere(pmAOnly.email, mine.issueId)
    expect(e.sameOrganisation).toEqual([])
  })

  it('another organisation is never named, not even for the admin', async () => {
    for (const email of [world.admin.email, pmBoth.email, world.customerA.email]) {
      const { elsewhere: e } = await elsewhere(email, mine.issueId)
      expect(JSON.stringify(e.sameOrganisation)).not.toContain(orgB.issueId)
    }
    const { elsewhere: fromB } = await elsewhere(world.admin.email, orgB.issueId)
    expect(fromB.sameOrganisation).toEqual([])
  })

  it('testers and a USER get 404 on the detail', async () => {
    const user = await makeUser('plain', Role.USER)
    for (const email of [world.testerActive.email, world.testerOther.email, user.email]) {
      const c = await Client.signIn(email)
      expect((await c.get(`/v1/triage/issues/${mine.issueId}`)).status, email).toBe(404)
    }
  })

  it('leak check: no other organisation text, ids, endpoint or names in the whole detail', async () => {
    const orgBProject = await prisma.project.findUniqueOrThrow({
      where: { id: world.projectB.id },
      select: { title: true, reference: true },
    })
    for (const email of [world.admin.email, pmBoth.email, world.customerA.email]) {
      const { body } = await elsewhere(email, mine.issueId)
      const json = JSON.stringify(body)
      for (const s of [
        orgB.issueId,
        orgB.reference,
        orgB.bug.id,
        orgB.bug.reference,
        orgB.bug.title,
        orgB.bug.description,
        orgBProject.title,
        orgBProject.reference,
        'Org B',
        world.testerOther.id,
        world.customerB.id,
      ]) {
        expect(json, `${email}: ${s}`).not.toContain(s)
      }
      // Same-organisation rows carry no report text or ids of their reports.
      expect(json).not.toContain(sameSig.bug.description)
      expect(json).not.toContain(sameSig.bug.id)
    }
  })
})

describe('tier B: platform-wide, anonymised', () => {
  /** n other-organisation issues with this signature, one organisation each unless an org is given. */
  async function spread(sig: string, count: number, orgProject?: { id: string; buildId: string }) {
    const out = []
    for (let i = 0; i < count; i++)
      out.push(await issueIn(orgProject ?? (await makeOrg()).project, { signature: sig }))
    return out
  }

  it('2 other organisations is null even with 5 issues; 3 organisations is 3-9', async () => {
    const sig = tok('RangeError: two orgs')
    const mine = await issueIn(projectA(), { signature: sig })
    const o1 = await makeOrg()
    const o2 = await makeOrg()
    await spread(sig, 3, o1.project)
    await spread(sig, 2, o2.project)
    expect((await elsewhere(world.admin.email, mine.issueId)).elsewhere.platformWide).toBeNull()
    await spread(sig, 1)
    const pw = (await elsewhere(world.admin.email, mine.issueId)).elsewhere.platformWide
    expect(pw).toEqual({ organisations: '3-9', outcomes: null })
  })

  it('4 other issues is null, 5 is shown; the own organisation never counts', async () => {
    const sig = tok('SyntaxError: four issues')
    const mine = await issueIn(projectA(), { signature: sig })
    const o1 = await makeOrg()
    await spread(sig, 1, o1.project)
    await spread(sig, 2) // 3 organisations, 3 issues
    // Two more in the viewer's own organisation: counted, they would make 5 issues.
    await spread(sig, 2, projectA2)
    expect((await elsewhere(world.admin.email, mine.issueId)).elsewhere.platformWide).toBeNull()
    await spread(sig, 1, o1.project) // 4 other issues
    expect((await elsewhere(world.admin.email, mine.issueId)).elsewhere.platformWide).toBeNull()
    await spread(sig, 1, o1.project) // 5
    expect((await elsewhere(world.admin.email, mine.issueId)).elsewhere.platformWide).toEqual({
      organisations: '3-9',
      outcomes: null,
    })
  })

  it('outcomes are null at 4 decided issues and shown at 5', async () => {
    const sig = tok('TimeoutError: outcomes')
    const mine = await issueIn(projectA(), { signature: sig })
    const others = await spread(sig, 6)
    const day = 86_400_000
    const t0 = new Date('2026-03-02T10:00:00Z')
    const decide = async (
      i: number,
      how: 'fix' | 'notABug',
      days: number,
      priority: TriagePriority,
    ) => {
      const id = others[i]!.issueId
      await prisma.triageIssue.update({
        where: { id },
        data: { createdAt: t0, priority, status: how === 'fix' ? 'FIXED' : 'NOT_A_BUG' },
      })
      const project = await prisma.triageIssue.findUniqueOrThrow({
        where: { id },
        select: { projectId: true },
      })
      if (how === 'fix') {
        await prisma.triageDecision.create({
          data: {
            projectId: project.projectId,
            issueId: id,
            action: 'MARK_FIXED',
            source: 'HUMAN',
            actorId: world.admin.id,
            createdAt: new Date(t0.getTime() + days * day),
          },
        })
      }
    }
    await decide(0, 'notABug', 0, 'P2')
    await decide(1, 'fix', 2, 'P1')
    await decide(2, 'fix', 4, 'P1')
    await decide(3, 'fix', 10, 'P3')
    expect((await elsewhere(world.admin.email, mine.issueId)).elsewhere.platformWide).toEqual({
      organisations: '3-9',
      outcomes: null,
    })
    await decide(4, 'fix', 6, 'P2')
    const pw = (await elsewhere(world.admin.email, mine.issueId)).elsewhere.platformWide
    // 1 of 5 not a bug = 20 %; fix days 2, 4, 6, 10 -> median 5; P1 x2, P2 x2 -> the higher of the tie, P1.
    expect(pw).toEqual({
      organisations: '3-9',
      outcomes: { decided: '5-9', notABugPercent: 20, medianDaysToFix: 5, commonPriority: 'P1' },
    })
    expect(JSON.stringify(pw)).not.toContain(sig)
  })

  it('platform staff see 10+; a customer and a read-only sub-admin never see tier B', async () => {
    const sig = tok('Error: ten orgs')
    const mine = await issueIn(projectA(), { signature: sig })
    const others = await spread(sig, 10)
    for (const email of [world.admin.email, pmAOnly.email]) {
      const { elsewhere: e, body } = await elsewhere(email, mine.issueId)
      expect(e.platformWide, email).toEqual({ organisations: '10+', outcomes: null })
      const json = JSON.stringify(body.elsewhere)
      expect(json).not.toContain(sig)
      for (const o of others) {
        expect(JSON.stringify(body)).not.toContain(o.issueId)
        expect(JSON.stringify(body)).not.toContain(o.bug.title)
      }
    }
    const readOnly = await makeUser('readonly', Role.SUB_ADMIN)
    const perm = await prisma.permission.findUniqueOrThrow({ where: { code: 'bug.read' } })
    await prisma.userPermission.create({ data: { userId: readOnly.id, permissionId: perm.id } })
    for (const email of [world.customerA.email, world.customerAMember.email, readOnly.email]) {
      expect((await elsewhere(email, mine.issueId)).elsewhere.platformWide, email).toBeNull()
    }
  })

  it('an equal endpoint and frame across organisations gives nothing', async () => {
    const mine = await issueIn(projectA(), {
      signature: null,
      endpoint: 'GET /api/shared-endpoint',
      frame: 'shared.ts:1',
    })
    for (let i = 0; i < 6; i++) {
      await issueIn((await makeOrg()).project, {
        signature: null,
        endpoint: 'GET /api/shared-endpoint',
        frame: 'shared.ts:1',
      })
    }
    const { elsewhere: e } = await elsewhere(world.admin.email, mine.issueId)
    expect(e).toEqual({ sameOrganisation: [], platformWide: null })
  })
})
