import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { BugSeverity, FileScope, UserStatus } from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import {
  analysisRequesterFor,
  buildAnalysisInput,
  ingestReport,
  normaliseReport,
  NO_MANAGER_REASON,
} from '../../src/modules/triage/ingest/index.js'
import { resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'

/**
 * Ingestion against a real Postgres: the profile is derived and stored without
 * touching the report, only finished uploads count as evidence, executions are
 * linked, the AI requester is the project's manager, and the analysis input is
 * built from one project's rows only, without internal notes.
 */

let w: World

beforeEach(async () => {
  await resetDatabase()
  w = await seedWorld()
})

afterAll(async () => {
  await prisma.$disconnect()
})

let fileSeq = 0
async function attach(bugId: string, name: string, mimeType: string, isComplete = true) {
  const file = await prisma.fileObject.create({
    data: {
      scope: FileScope.BUG_ATTACHMENT,
      storageKey: `test/bug/${++fileSeq}-${name}`,
      driver: 'local',
      originalName: name,
      mimeType,
      sizeBytes: 1000 + fileSeq,
      uploadedById: w.testerActive.id,
      isComplete,
    },
  })
  const att = await prisma.bugAttachment.create({ data: { bugId, fileId: file.id } })
  return { fileId: file.id, attachmentId: att.id }
}

async function bug(projectId: string, buildId: string, over: Record<string, unknown> = {}) {
  return prisma.bug.create({
    data: {
      reference: `BUG-T-${++fileSeq}`,
      projectId,
      buildId,
      reportedById: w.testerActive.id,
      title: 'Coupon apply returns 500',
      description: 'Applying SAVE10 on the cart fails.',
      stepsToReproduce: '1. Add an item\n2. Apply SAVE10',
      expectedResult: 'Total drops by 10 percent',
      actualResult: 'POST /api/cart/123/coupons returns 500 Internal Server Error',
      severity: BugSeverity.HIGH,
      ...over,
    },
  })
}

async function issueFor(projectId: string, bugIds: string[], memberProjectId = projectId) {
  const issue = await prisma.triageIssue.create({
    data: {
      reference: `TRI-T-${++fileSeq}`,
      projectId,
      title: 'Coupon failure',
      firstReportedAt: new Date(),
      lastReportedAt: new Date(),
    },
  })
  for (const bugId of bugIds) {
    await prisma.triageIssueReport.create({
      data: { issueId: issue.id, bugId, projectId: memberProjectId, source: 'SYSTEM' },
    })
  }
  return issue.id
}

describe('normaliseReport', () => {
  it('stores the derived profile and leaves the report untouched', async () => {
    await prisma.bug.update({
      where: { id: w.bugA.id },
      data: {
        actualResult: "TypeError: Cannot read properties of undefined (reading 'id')",
        expectedResult: 'Payment completes',
        browser: 'Chrome 120.0.6099',
        osName: 'Android',
        osVersion: '14',
      },
    })
    const before = await prisma.bug.findUniqueOrThrow({ where: { id: w.bugA.id } })
    await attach(w.bugA.id, 'checkout.png', 'image/png')

    const facts = await normaliseReport(w.bugA.id)

    const after = await prisma.bug.findUniqueOrThrow({ where: { id: w.bugA.id } })
    expect(after).toEqual(before)

    const p = await prisma.triageReportProfile.findUniqueOrThrow({ where: { bugId: w.bugA.id } })
    expect(p.projectId).toBe(w.projectA.id)
    expect(p.contentHash).toBe(facts.contentHash)
    expect(p.errorSignature).toBe('typeerror: cannot read properties of undefined (reading <str>)')
    expect(p.environment).toMatchObject({
      browser: 'Chrome',
      browserVersion: '120.0.6099',
      os: 'Android',
      osVersion: '14',
    })
    expect(p.evidence).toEqual([
      expect.objectContaining({ kind: 'image', mime: 'image/png', name: 'checkout.png' }),
    ])
    expect(p.missingInfo).toEqual([])
  })

  it('flags what the report leaves out instead of filling it in', async () => {
    await normaliseReport(w.bugA.id)
    const p = await prisma.triageReportProfile.findUniqueOrThrow({ where: { bugId: w.bugA.id } })
    expect(p.missingInfo).toEqual(['expected', 'actual', 'environment', 'evidence'])
    expect(p.environment).toEqual({
      browser: null,
      browserVersion: null,
      os: null,
      osVersion: null,
      device: null,
      appVersion: null,
      network: null,
    })
    expect(p.errorSignature).toBeNull()
  })

  it('counts only finished uploads as evidence, and re-normalises when one finishes', async () => {
    const pending = await attach(w.bugA.id, 'console.log', 'text/plain', false)
    const first = await normaliseReport(w.bugA.id)
    expect(first.evidence).toEqual([])
    expect(first.missingInfo).toContain('evidence')

    await prisma.fileObject.update({ where: { id: pending.fileId }, data: { isComplete: true } })
    const second = await normaliseReport(w.bugA.id)
    expect(second.contentHash).not.toBe(first.contentHash)
    const p = await prisma.triageReportProfile.findUniqueOrThrow({ where: { bugId: w.bugA.id } })
    expect(p.evidence).toEqual([expect.objectContaining({ fileId: pending.fileId, kind: 'log' })])
  })

  it('does not rewrite an unchanged profile, and does when the report changes', async () => {
    await normaliseReport(w.bugA.id)
    const p1 = await prisma.triageReportProfile.findUniqueOrThrow({ where: { bugId: w.bugA.id } })
    await new Promise((r) => setTimeout(r, 20))
    await normaliseReport(w.bugA.id)
    const p2 = await prisma.triageReportProfile.findUniqueOrThrow({ where: { bugId: w.bugA.id } })
    expect(p2.updatedAt).toEqual(p1.updatedAt)

    await prisma.bug.update({
      where: { id: w.bugA.id },
      data: { actualResult: 'Shows ERR_CONNECTION_RESET' },
    })
    await normaliseReport(w.bugA.id)
    const p3 = await prisma.triageReportProfile.findUniqueOrThrow({ where: { bugId: w.bugA.id } })
    expect(p3.errorSignature).toBe('err_connection_reset')
    expect(p3.contentHash).not.toBe(p1.contentHash)
  })

  it('links the latest execution that produced the bug', async () => {
    const tc = await prisma.testCase.create({
      data: {
        buildId: w.projectA.buildId,
        title: 'Pay with UPI',
        description: 'Checkout via UPI',
        steps: '1. Add to cart 2. Pay with UPI',
        expectedResult: 'Order placed',
        createdById: w.admin.id,
      },
    })
    const tr = await prisma.testReport.create({
      data: {
        testCaseId: tc.id,
        buildId: w.projectA.buildId,
        testerId: w.testerActive.id,
        result: 'FAIL',
        browsers: 'Firefox 121',
        linkedBugId: w.bugA.id,
      },
    })
    const facts = await normaliseReport(w.bugA.id)
    expect(facts.testCaseId).toBe(tc.id)
    expect(facts.testReportId).toBe(tr.id)
    expect(facts.environment.browser).toBe('Firefox')
    const p = await prisma.triageReportProfile.findUniqueOrThrow({ where: { bugId: w.bugA.id } })
    expect(p.testReportId).toBe(tr.id)
  })

  it('refuses a deleted or unknown report', async () => {
    await prisma.bug.update({ where: { id: w.bugA.id }, data: { deletedAt: new Date() } })
    await expect(normaliseReport(w.bugA.id)).rejects.toMatchObject({ statusCode: 404 })
    await expect(normaliseReport('cnotabug00000000000000000')).rejects.toMatchObject({
      statusCode: 404,
    })
    expect(await prisma.triageReportProfile.count()).toBe(0)
  })
})

describe('analysisRequesterFor / ingestReport', () => {
  it('has no requester, with a sentence, when the project has no manager', async () => {
    expect(await analysisRequesterFor(w.projectA.id)).toEqual({
      userId: null,
      reason: NO_MANAGER_REASON,
    })
  })

  it('picks the earliest active manager of that project only', async () => {
    await prisma.managerAssignment.create({
      data: {
        managerId: w.subAdminLimited.id,
        projectId: w.projectB.id,
        assignedAt: new Date('2026-01-01'),
      },
    })
    expect((await analysisRequesterFor(w.projectA.id)).userId).toBeNull()

    await prisma.managerAssignment.create({
      data: {
        managerId: w.subAdminFull.id,
        projectId: w.projectA.id,
        assignedAt: new Date('2026-03-01'),
      },
    })
    await prisma.managerAssignment.create({
      data: { managerId: w.admin.id, projectId: w.projectA.id, assignedAt: new Date('2026-02-01') },
    })
    expect(await analysisRequesterFor(w.projectA.id)).toEqual({ userId: w.admin.id })

    await prisma.user.update({ where: { id: w.admin.id }, data: { status: UserStatus.SUSPENDED } })
    expect(await analysisRequesterFor(w.projectA.id)).toEqual({ userId: w.subAdminFull.id })
  })

  it('ingestReport normalises and names the requester', async () => {
    await prisma.managerAssignment.create({
      data: { managerId: w.subAdminFull.id, projectId: w.projectA.id },
    })
    const out = await ingestReport(w.bugA.id)
    expect(out.facts.bugId).toBe(w.bugA.id)
    expect(out.requester).toEqual({ userId: w.subAdminFull.id })
    expect(await prisma.triageReportProfile.count({ where: { bugId: w.bugA.id } })).toBe(1)
  })
})

describe('buildAnalysisInput', () => {
  it('carries reports, profiles, finished attachments, executions and public comments with their ids', async () => {
    const second = await bug(w.projectA.id, w.projectA.buildId)
    const done = await attach(second.id, 'network.har', 'application/json')
    await attach(second.id, 'half.mp4', 'video/mp4', false)
    const pub = await prisma.bugComment.create({
      data: { bugId: second.id, authorId: w.customerA.id, body: 'Still happens on build 2' },
    })
    await prisma.bugComment.create({
      data: {
        bugId: second.id,
        authorId: w.admin.id,
        body: 'INTERNAL: tester rating low',
        isInternal: true,
      },
    })
    const tc = await prisma.testCase.create({
      data: {
        buildId: w.projectA.buildId,
        title: 'Apply coupon',
        description: 'Coupon on cart',
        steps: '1. Add item 2. Apply SAVE10',
        expectedResult: 'Discount applied',
        createdById: w.admin.id,
      },
    })
    const tr = await prisma.testReport.create({
      data: {
        testCaseId: tc.id,
        buildId: w.projectA.buildId,
        testerId: w.testerActive.id,
        result: 'FAIL',
        notes: 'Fails on apply',
        linkedBugId: second.id,
      },
    })
    const issueId = await issueFor(w.projectA.id, [w.bugA.id, second.id])

    const input = await buildAnalysisInput(issueId)
    expect(input.testReports).toEqual([
      { id: tr.id, bugId: second.id, testCaseId: tc.id, result: 'FAIL', notes: 'Fails on apply' },
    ])

    expect(input.projectId).toBe(w.projectA.id)
    expect(input.issueId).toBe(issueId)
    expect(input.reports.map((r) => r.bugId)).toEqual([w.bugA.id, second.id])
    expect(input.reports[1]!.profile?.endpoints).toEqual(['POST /api/cart/:id/coupons'])
    expect(input.attachments).toEqual([
      {
        id: done.attachmentId,
        bugId: second.id,
        kind: 'log',
        mime: 'application/json',
        name: 'network.har',
      },
    ])
    expect(input.comments).toEqual([
      { id: pub.id, bugId: second.id, body: 'Still happens on build 2' },
    ])
    expect(JSON.stringify(input)).not.toContain('INTERNAL')
  })

  it('leaves out deleted reports and anything from another project', async () => {
    const deleted = await bug(w.projectA.id, w.projectA.buildId, { deletedAt: new Date() })
    const foreign = await bug(w.projectB.id, w.projectB.buildId, {
      title: 'PROJECT B SECRET TITLE',
    })
    await prisma.bugComment.create({
      data: { bugId: foreign.id, authorId: w.customerB.id, body: 'PROJECT B COMMENT' },
    })
    // A membership row that claims project A for a project B bug must not leak it.
    const issueId = await issueFor(w.projectA.id, [w.bugA.id, deleted.id])
    await prisma.triageIssueReport.create({
      data: { issueId, bugId: foreign.id, projectId: w.projectA.id, source: 'SYSTEM' },
    })
    await prisma.triageMatch.create({
      data: {
        projectId: w.projectB.id,
        bugId: foreign.id,
        candidateBugId: w.bugA.id,
        kind: 'RELATED',
        method: 'SYSTEM',
        confidence: 40,
        signals: [],
        explanation: 'PROJECT B MATCH',
      },
    })

    const input = await buildAnalysisInput(issueId)
    expect(input.reports.map((r) => r.bugId)).toEqual([w.bugA.id])
    const text = JSON.stringify(input)
    expect(text).not.toContain('PROJECT B')
    expect(input.matches).toEqual([])
  })

  it('caps long text and stays within the budget', async () => {
    const long = 'x'.repeat(9000)
    const big = await bug(w.projectA.id, w.projectA.buildId, { description: long })
    const issueId = await issueFor(w.projectA.id, [big.id])
    const input = await buildAnalysisInput(issueId)
    expect(input.reports[0]!.description.length).toBeLessThanOrEqual(2000)
    expect(JSON.stringify(input).length).toBeLessThanOrEqual(50_000)
  })

  it('is 404 for an unknown issue', async () => {
    await expect(buildAnalysisInput('cnotanissue00000000000000')).rejects.toMatchObject({
      statusCode: 404,
    })
  })
})
