import { existsSync, readFileSync } from 'node:fs'
import { it } from 'vitest'
import { AssignmentStatus, ProjectStatus, Role, TesterStatus, UserStatus } from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { hashPassword } from '../../src/lib/password.js'
import { PASSWORD, seedWorld, type World } from '../helpers/fixtures.js'
import { Client } from '../helpers/client.js'
import type {
  AnalysisInput,
  AnalysisOutput,
  CompareOutput,
} from '../../src/modules/triage/triage.types.js'

/**
 * Shared harness for the triage end-to-end tests (BT-H). Everything goes
 * through the real HTTP routes and the real detached pipeline; only the AI is
 * scripted (setTriageAiForTests). No paid AI, no AI Studio, no network.
 */

// ─── Integration gate ────────────────────────────────────────────────────────

const src = (p: string) => new URL(`../../src/${p}`, import.meta.url)
const has = (p: string) => existsSync(src(p))
const contains = (p: string, text: string) => has(p) && readFileSync(src(p), 'utf8').includes(text)

/** What each lane must have landed for the end-to-end tests to run. */
export const LANES = {
  BT1:
    has('modules/triage/triage.routes.ts') &&
    !contains('modules/triage/triage.service.ts', 'not implemented yet'),
  BT2:
    has('modules/triage/ingest/index.ts') &&
    !contains('modules/triage/ingest/index.ts', 'LOCAL STUB'),
  BT3: has('modules/triage/ai/client.ts'),
  BT4: has('modules/triage/match/match.service.ts'),
  BT5:
    has('modules/triage/lifecycle/index.ts') &&
    contains('modules/bugs/bugs.service.ts', 'onBugStatusChanged('),
}
export const INTEGRATED = Object.values(LANES).every(Boolean)

/** A test that needs every lane: todo until the integration lands, then it runs. */
export function itInt(name: string, fn: () => Promise<void>, timeout?: number) {
  if (INTEGRATED) it(name, fn, timeout ?? 60_000)
  else it.todo(`${name} (todo until integration)`)
}

// ─── Scripted AI ─────────────────────────────────────────────────────────────
// Structural copies of BT3's TriageAi / AiResult, so this file type-checks
// before ai/ lands. After integration, `setScriptedAi` hands it to the real
// setTriageAiForTests.

type AiFailure = 'AI_OFF' | 'NO_KEY' | 'KEY_UNUSABLE' | 'PROVIDER_FAILED' | 'INVALID_OUTPUT'
type AiResult<T> =
  | { ok: true; model: string; promptVersion: string; output: T }
  | { ok: false; reason: AiFailure; message: string }

export const FAKE_MODEL = 'scripted/triage-fake'

export const AI_MESSAGES = {
  NO_KEY: 'You have no AI key yet. Add one in AI Studio settings, or ask an admin to assign one.',
  PROVIDER_FAILED: 'The AI provider did not answer. The triage without AI still stands.',
  INVALID_OUTPUT:
    'The AI answered in a form that could not be used, so nothing was saved. Try again.',
} as const

export type AiMode = 'ok' | 'NO_KEY' | 'KEY_UNUSABLE' | 'PROVIDER_FAILED' | 'INVALID_OUTPUT'

export class ScriptedAi {
  mode: AiMode = 'ok'
  /** compare(): which candidates the "model" calls the same defect. Default: none. */
  compareScript: (report: AnalysisInput, candidates: AnalysisInput[]) => CompareOutput['verdicts'] =
    () => []
  readonly calls: { task: 'analyse' | 'compare'; userId: string; bugIds: string[] }[] = []
  /** The person's keys, and which is chosen; choosing one through `keys` changes it. */
  keyList = [
    { id: 'key-a', label: 'Key A', kind: 'personal', model: 'model-a', status: 'working' },
    { id: 'key-b', label: 'Key B', kind: 'organisational', model: 'model-b', status: 'failed' },
  ] as const
  chosenId: string | null = 'key-a'

  keys(_userId: string, keyId?: string) {
    if (keyId) {
      if (!this.keyList.some((k) => k.id === keyId)) {
        return Promise.resolve({
          ok: false as const,
          message: 'That AI key is not available to you.',
        })
      }
      this.chosenId = keyId
    }
    return Promise.resolve({ ok: true as const, chosenId: this.chosenId, keys: [...this.keyList] })
  }

  analyse(input: AnalysisInput, ctx: { userId: string }): Promise<AiResult<AnalysisOutput>> {
    this.calls.push({
      task: 'analyse',
      userId: ctx.userId,
      bugIds: input.reports.map((r) => r.bugId),
    })
    if (this.mode !== 'ok') return Promise.resolve(this.failure())
    return Promise.resolve({
      ok: true,
      model: FAKE_MODEL,
      promptVersion: 'triage-analyse/1',
      output: scriptedAnalysis(input),
    })
  }

  compare(
    report: AnalysisInput,
    candidates: AnalysisInput[],
    ctx: { userId: string },
  ): Promise<AiResult<CompareOutput>> {
    this.calls.push({
      task: 'compare',
      userId: ctx.userId,
      bugIds: report.reports.map((r) => r.bugId),
    })
    if (this.mode !== 'ok') return Promise.resolve(this.failure())
    return Promise.resolve({
      ok: true,
      model: FAKE_MODEL,
      promptVersion: 'triage-compare/1',
      output: { verdicts: this.compareScript(report, candidates) },
    })
  }

  reset() {
    this.chosenId = 'key-a'
    this.mode = 'ok'
    this.compareScript = () => []
    this.calls.length = 0
  }

  private failure<T>(): AiResult<T> {
    const reason = this.mode as Exclude<AiMode, 'ok'>
    const message =
      reason === 'KEY_UNUSABLE'
        ? 'Your AI key was refused by the provider. Check it in AI Studio settings.'
        : AI_MESSAGES[reason]
    return { ok: false, reason, message }
  }
}

/** Marker for the one recommendation whose evidence is invented; storage must drop it. */
export const FABRICATED_IMPACT = 'Every customer on every page is affected.'

/**
 * A plausible analysis citing the input's own rows (quotes taken verbatim), so
 * BT3's evidence check keeps it, plus one IMPACT item citing a row that does
 * not exist, which must be dropped.
 */
export function scriptedAnalysis(input: AnalysisInput): AnalysisOutput {
  const r = input.reports[0]!
  const quote = (r.actualResult ?? r.description).slice(0, 60)
  const cite = [
    {
      type: 'bug' as const,
      id: r.bugId,
      field: r.actualResult ? 'actualResult' : 'description',
      quote,
    },
  ]
  return {
    SUMMARY: {
      value: { text: `Payment fails: ${r.title}` },
      rationale: 'The reports say so.',
      evidence: cite,
      confidence: 80,
    },
    SEVERITY: {
      value: { severity: 'CRITICAL' },
      rationale: 'Checkout is blocked.',
      evidence: cite,
      confidence: 75,
    },
    PRIORITY: {
      value: { priority: 'P0', factors: ['workflow blocked', 'revenue'] },
      rationale: 'Customers cannot pay.',
      evidence: cite,
      confidence: 70,
    },
    ROOT_CAUSE: {
      value: {
        hypothesis: 'The payment endpoint throws on a null UPI handle.',
        component: 'payments',
      },
      rationale: 'The 500 comes from the payment call.',
      evidence: cite,
      confidence: 55,
    },
    INVESTIGATION: {
      value: {
        steps: ['Read the payment service logs for the 500', 'Retry with a valid UPI handle'],
      },
      rationale: 'Narrows the failing call.',
      evidence: cite,
      confidence: 60,
    },
    IMPACT: {
      value: { text: FABRICATED_IMPACT, areas: ['everything'] },
      rationale: 'Invented.',
      evidence: [{ type: 'bug', id: 'cl0000000000000000000000x', field: 'actualResult' }],
      confidence: 90,
    },
  }
}

/** Installs the scripted AI through BT3's seam (dynamic: ai/ may not exist yet). */
export async function setScriptedAi(ai: ScriptedAi | null): Promise<void> {
  const mod = (await import('../../src/modules/triage/ai/index.js')) as {
    setTriageAiForTests(fake: unknown): void
  }
  mod.setTriageAiForTests(ai)
}

// ─── Waiting for the detached pipeline ───────────────────────────────────────

const OPEN = ['QUEUED', 'RUNNING'] as const

async function poll(what: string, done: () => Promise<boolean>, ms = 20_000): Promise<void> {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (await done()) return
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new Error(`Timed out waiting for ${what}`)
}

/** No triage run of this project is QUEUED or RUNNING. */
export async function projectSettled(projectId: string) {
  return (await prisma.triageRun.count({ where: { projectId, status: { in: [...OPEN] } } })) === 0
}

/** The report is placed in an issue and every run of its project has finished. */
export async function settleBug(bugId: string, ms?: number): Promise<{ issueId: string }> {
  const bug = await prisma.bug.findUniqueOrThrow({
    where: { id: bugId },
    select: { projectId: true },
  })
  await poll(
    `triage of ${bugId}`,
    async () => (await issueOf(bugId)) !== null && (await projectSettled(bug.projectId)),
    ms,
  )
  return { issueId: (await issueOf(bugId))! }
}

/** Waits for one run (e.g. from POST /analyse) and everything it queued. */
export async function settleRun(runId: string) {
  const run = await prisma.triageRun.findUniqueOrThrow({
    where: { id: runId },
    select: { projectId: true },
  })
  await poll(`run ${runId}`, async () => {
    const r = await prisma.triageRun.findUniqueOrThrow({
      where: { id: runId },
      select: { status: true },
    })
    return (
      !OPEN.includes(r.status as (typeof OPEN)[number]) && (await projectSettled(run.projectId))
    )
  })
  return prisma.triageRun.findUniqueOrThrow({ where: { id: runId } })
}

export async function issueOf(bugId: string): Promise<string | null> {
  const m = await prisma.triageIssueReport.findUnique({
    where: { bugId },
    select: { issueId: true },
  })
  return m?.issueId ?? null
}

// ─── World ───────────────────────────────────────────────────────────────────

export interface TriageWorld extends World {
  /** SUB_ADMIN with no permissions, assigned manager of project A (relation `project:manager`). */
  pm: { id: string; email: string }
  /** Second tester, active on project A. */
  tester2: { id: string; email: string }
  /** Project in org A with an active tester and NO manager (deterministic-only triage). */
  projectC: { id: string; buildId: string }
}

async function makeUser(email: string, role: Role, firstName: string) {
  return prisma.user.create({
    data: {
      email,
      passwordHash: await hashPassword(PASSWORD),
      role,
      status: UserStatus.ACTIVE,
      emailVerifiedAt: new Date(),
      firstName,
      lastName: 'Test',
      countryCode: 'IN',
    },
    select: { id: true, email: true },
  })
}

/** seedWorld() plus a project manager, a second tester on A and a manager-less project C. */
export async function seedTriageWorld(): Promise<TriageWorld> {
  const world = await seedWorld()

  const pm = await makeUser('pm-a@test.local', Role.SUB_ADMIN, 'PMA')
  await prisma.managerAssignment.create({
    data: { managerId: pm.id, projectId: world.projectA.id },
  })

  const tester2 = await makeUser('tester-2@test.local', Role.TESTER, 'TSecond')
  await prisma.testerProfile.create({
    data: {
      userId: tester2.id,
      status: TesterStatus.ACTIVE,
      verifiedAt: new Date(),
      ndaAcceptedAt: new Date(),
      countryCode: 'IN',
    },
  })
  await prisma.projectAssignment.create({
    data: {
      projectId: world.projectA.id,
      buildId: world.projectA.buildId,
      testerId: tester2.id,
      status: AssignmentStatus.ACTIVE,
      respondedAt: new Date(),
    },
  })

  const projectC = await prisma.project.create({
    data: {
      reference: 'C4T-TEST-0003',
      organisationId: world.orgA.id,
      createdById: world.customerA.id,
      title: 'Project C (no manager)',
      status: ProjectStatus.IN_PROGRESS,
      builds: { create: { name: 'Original build', isDefault: true } },
    },
    select: { id: true, builds: { select: { id: true } } },
  })
  const buildC = projectC.builds[0]!.id
  await prisma.projectAssignment.create({
    data: {
      projectId: projectC.id,
      buildId: buildC,
      testerId: world.testerActive.id,
      status: AssignmentStatus.ACTIVE,
      respondedAt: new Date(),
    },
  })

  return { ...world, pm, tester2, projectC: { id: projectC.id, buildId: buildC } }
}

export async function signInAll(w: TriageWorld) {
  const [admin, pm, customerA, customerB, tester, tester2, testerOther, subLimited] =
    await Promise.all([
      Client.signIn(w.admin.email),
      Client.signIn(w.pm.email),
      Client.signIn(w.customerA.email),
      Client.signIn(w.customerB.email),
      Client.signIn(w.testerActive.email),
      Client.signIn(w.tester2.email),
      Client.signIn(w.testerOther.email),
      Client.signIn(w.subAdminLimited.email),
    ])
  return { admin, pm, customerA, customerB, tester, tester2, testerOther, subLimited }
}
export type Clients = Awaited<ReturnType<typeof signInAll>>

// ─── Realistic reports ───────────────────────────────────────────────────────

export interface BugBody {
  title: string
  description: string
  stepsToReproduce: string
  expectedResult: string
  actualResult: string
  severity: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW'
  browser?: string
  osName?: string
  osVersion?: string
  deviceModel?: string
  appVersion?: string
}

const UPI_STEPS =
  '1. Add any product to the cart\n2. Go to checkout\n3. Choose UPI and enter a UPI id\n4. Tap Pay'

/** One defect (UPI checkout 500), told three ways by different testers. */
export const UPI_500 = {
  first: {
    title: 'Checkout fails when paying with UPI',
    description: 'Paying with UPI never completes. The spinner stops and an error toast appears.',
    stepsToReproduce: UPI_STEPS,
    expectedResult: 'The order is placed and the confirmation page opens.',
    actualResult:
      "POST /api/payments/upi/7781 returns 500 Internal Server Error. Console: TypeError: Cannot read properties of null (reading 'handle')",
    severity: 'HIGH',
    browser: 'Chrome 131',
    osName: 'Windows',
    osVersion: '11',
  },
  /** Same failure, different words, different order id and browser. */
  sameDifferentWords: {
    title: 'Unable to place order - UPI payment error',
    description: 'Tried to buy a phone case, payment with UPI just errors out every time.',
    stepsToReproduce: UPI_STEPS,
    expectedResult: 'Payment succeeds and I see my order number.',
    actualResult:
      'Error toast "Something went wrong". Network tab: POST /api/payments/upi/9034 -> 500 Internal Server Error. TypeError: Cannot read properties of null (reading \'handle\')',
    severity: 'CRITICAL',
    browser: 'Firefox 133',
    osName: 'macOS',
    osVersion: '15.1',
  },
  /** Same symptom, no technical facts at all: only the AI could relate it. */
  vague: {
    title: 'UPI is broken',
    description:
      'When I pay by UPI on checkout it does not work, I get an error message and no order.',
    stepsToReproduce: 'Go to checkout and pay by UPI.',
    expectedResult: 'The payment should work.',
    actualResult: 'It shows an error and nothing happens.',
    severity: 'HIGH',
  },
} satisfies Record<string, BugBody>

/** Looks like UPI_500 (title, page) but is a different defect: a validation bug on another endpoint. */
export const UPI_LOOKALIKE: BugBody = {
  title: 'Checkout fails when paying with UPI',
  description: 'Entering a UPI id with a dot in it is rejected as invalid.',
  stepsToReproduce: '1. Go to checkout\n2. Choose UPI\n3. Enter name.surname@okbank\n4. Tap Verify',
  expectedResult: 'A valid UPI id with a dot is accepted.',
  actualResult:
    'POST /api/payments/upi/validate returns 422 Unprocessable Entity with "invalid vpa".',
  severity: 'MEDIUM',
  browser: 'Chrome 131',
  osName: 'Android',
  osVersion: '14',
}

/** An unrelated defect on project A. */
export const SEARCH_EMPTY: BugBody = {
  title: 'Search returns no results for known products',
  description:
    'Searching for "running shoes" shows an empty list though the catalogue has 40 of them.',
  stepsToReproduce: '1. Open the home page\n2. Type running shoes in search\n3. Press Enter',
  expectedResult: 'Matching products are listed.',
  actualResult: 'GET /api/search?q=running+shoes returns 200 with an empty items array.',
  severity: 'MEDIUM',
  browser: 'Safari 18',
  osName: 'iOS',
  osVersion: '18.1',
}

/** A report missing nearly everything a developer needs (scenario 12). */
export const INCOMPLETE: BugBody = {
  title: 'Profile page broken',
  description: 'The profile page does not work properly.',
  stepsToReproduce: 'Open it.',
  expectedResult: 'It works.',
  actualResult: 'It does not.',
  severity: 'LOW',
}

/**
 * Tester submits through the real route, then triage is started as it is when
 * someone clicks Triage (here for the project's manager). Returns the bug id.
 */
export async function submitBug(client: Client, projectId: string, body: BugBody): Promise<string> {
  const res = await client.post('/v1/bugs', { projectId, ...body })
  if (res.status !== 201) throw new Error(`POST /v1/bugs ${res.status} ${JSON.stringify(res.body)}`)
  const bugId = res.body.data.id as string
  const manager = await prisma.managerAssignment.findFirst({
    where: { projectId },
    orderBy: { assignedAt: 'asc' },
    select: { managerId: true },
  })
  const { scheduleRun } = await import('../../src/modules/triage/lifecycle/index.js')
  await scheduleRun('INGEST', { projectId, bugId, requestedById: manager?.managerId })
  return bugId
}
