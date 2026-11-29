import {
  BugTrackerProvider,
  ExternalIssueStatus,
  type Prisma,
  TriageDecisionAction,
  type TriageIssueStatus,
  type TriagePriority,
} from '@prisma/client'
import { env } from '../../config/env.js'
import { prisma } from '../../lib/prisma.js'
import { can } from '../../lib/access/policy.js'
import { bugRelations } from '../../lib/access/relations.js'
import { BadRequestError, ConflictError, ForbiddenError } from '../../lib/errors.js'
import { logger } from '../../lib/logger.js'
import { issueAccessFor, type ProjectAccess } from '../triage/triage.service.js'
import { assessOne } from '../triage/recommend/read-model.js'
import {
  isFixedSide,
  type ExternalIssueView,
  type IssueDetailCore,
  type TriageJiraBlock,
  type TriageJiraView,
} from '../triage/triage.types.js'
import {
  ATTACHMENT_SELECT,
  ENVIRONMENT_SELECT,
  attachmentLinks,
  attachmentsSection,
  callJira,
  claim,
  createJiraIssue,
  environmentLines,
  issueSelect,
  jiraMessage,
  section,
  type Created,
  type JiraConnection,
} from './bug-tracker.service.js'

/**
 * Jira from a triage issue (PHASE_4_DESIGN §2, lane P4J), on the existing
 * bug-tracker connection, client, outbound checks and error sentences.
 *
 * Owner 2026-11-29: create, link and read status only. Nothing is written to
 * Jira after the create, and no Crowd4Test status ever moves because of Jira:
 * a check stores what Jira says, records "resolved"/"reopened" once when the
 * status category crosses Done, and the page shows a hint. A person decides.
 */

const JIRA = BugTrackerProvider.JIRA_CLOUD
const LIVE_MEMBER = { bug: { deletedAt: null } } satisfies Prisma.TriageIssueReportWhereInput
/** A key checked this recently is not fetched again (button). */
export const CHECK_COOLDOWN_MS = 5 * 60_000
/** A detail read by a manager refreshes keys older than this (in the background). */
export const LAZY_CHECK_MS = 6 * 60 * 60_000
const MAX_KEYS_CHECKED = 5
const MAX_LISTED = 20

const TRIAGE_PRIORITY: Record<TriagePriority, string> = {
  P0: 'Highest',
  P1: 'High',
  P2: 'Medium',
  P3: 'Low',
}

const REMOTE_CATEGORIES = ['new', 'indeterminate', 'done'] as const
type RemoteCategory = (typeof REMOTE_CATEGORIES)[number]

const triageIssueSelect = {
  ...issueSelect,
  bugId: true,
  remoteStatus: true,
  remoteCategory: true,
  remoteResolvedAt: true,
  checkedAt: true,
  checkError: true,
} satisfies Prisma.BugExternalIssueSelect

interface TriageJiraContext {
  issue: { id: string; projectId: string; status: TriageIssueStatus }
  /** Live member bug ids, earliest report first. */
  memberIds: string[]
  /** The key the issue itself was created in or linked to, if any. */
  issueKey: string | null
}

async function triageContext(issueId: string): Promise<TriageJiraContext> {
  const [issue, members, [decision]] = await Promise.all([
    prisma.triageIssue.findUniqueOrThrow({
      where: { id: issueId },
      select: { id: true, projectId: true, status: true },
    }),
    prisma.triageIssueReport.findMany({
      where: { issueId, ...LIVE_MEMBER },
      orderBy: { bug: { createdAt: 'asc' } },
      select: { bugId: true },
    }),
    prisma.triageDecision.findMany({
      where: { issueId, action: TriageDecisionAction.EXTERNAL_ISSUE, source: 'HUMAN' },
      orderBy: { createdAt: 'desc' },
      take: 1,
      select: { toValue: true },
    }),
  ])
  const key = (decision?.toValue as { key?: unknown } | null)?.key
  return {
    issue,
    memberIds: members.map((m) => m.bugId),
    issueKey: typeof key === 'string' ? key : null,
  }
}

/**
 * The bug-export rule on the issue's earliest live report: platform side and
 * the bug's customer, never testers (owner 2026-11-29).
 */
async function mayExport(user: Express.AuthenticatedUser, ctx: TriageJiraContext) {
  const first = ctx.memberIds[0]
  if (!first) return false
  const resolved = await bugRelations(user, first)
  return Boolean(resolved && can(user, 'bug.export', resolved.relations))
}

function hintFor(
  status: TriageIssueStatus,
  categories: (string | null)[],
): TriageJiraView['jira']['hint'] {
  const known = categories.filter((c): c is string => c !== null)
  if (known.length === 0) return null
  const done = known.every((c) => c === 'done')
  if (done && ['CONFIRMED', 'IN_PROGRESS', 'REOPENED'].includes(status)) return 'jiraDone'
  if (!done && isFixedSide(status)) return 'jiraOpen'
  return null
}

/** The detail's `jira` block for this caller (P4N's read model calls it). */
export async function triageJiraBlock(
  access: ProjectAccess,
  core: IssueDetailCore,
): Promise<TriageJiraBlock> {
  return jiraBlock(access, core.issue.id, core.issue.status, core.externalIssues)
}

async function jiraBlock(
  access: ProjectAccess,
  issueId: string,
  status: TriageIssueStatus,
  rows: ExternalIssueView[],
): Promise<TriageJiraBlock> {
  const [connection, exportable] = await Promise.all([
    prisma.bugTrackerConnection.findUnique({
      where: { organisationId: access.organisationId },
      select: { id: true },
    }),
    access.manage ? triageContext(issueId).then((ctx) => mayExport(access.user, ctx)) : false,
  ])
  const exported = rows.filter((r) => r.status === ExternalIssueStatus.EXPORTED && r.key)
  const keys = [...new Set(exported.map((r) => r.key!))]
  const byKey = new Map(exported.map((r) => [r.key!, r.remoteCategory]))
  return {
    connected: connection !== null,
    canExport: connection !== null && exportable,
    keys,
    hint: hintFor(
      status,
      keys.map((k) => byKey.get(k) ?? null),
    ),
  }
}

/** `{ externalIssues, jira }` for one issue: the answer of create, link and check. */
async function triageJiraView(access: ProjectAccess, issueId: string): Promise<TriageJiraView> {
  const ctx = await triageContext(issueId)
  const rows = await prisma.bugExternalIssue.findMany({
    where: { bugId: { in: ctx.memberIds }, provider: JIRA },
    select: triageIssueSelect,
  })
  const order = new Map(ctx.memberIds.map((id, i) => [id, i]))
  rows.sort((a, b) => order.get(a.bugId)! - order.get(b.bugId)!)
  const externalIssues = rows.map(({ updatedAt: _u, lastError: _l, remoteCategory, ...r }) => ({
    ...r,
    remoteCategory: asCategory(remoteCategory),
  }))
  return {
    externalIssues,
    jira: await jiraBlock(access, issueId, ctx.issue.status, externalIssues),
  }
}

const asCategory = (v: unknown): RemoteCategory | null =>
  REMOTE_CATEGORIES.includes(v as RemoteCategory) ? (v as RemoteCategory) : null

async function connectionFor(organisationId: string) {
  const c = await prisma.bugTrackerConnection.findUnique({ where: { organisationId } })
  if (!c) throw new BadRequestError('This organisation has no Jira connection yet')
  return c
}

/** Create/link: triage.manage on the issue, and the bug-export rule on its earliest report. */
async function authorizeTriageExport(user: Express.AuthenticatedUser, issueId: string) {
  const access = await issueAccessFor(user, issueId, 'triage.manage')
  const ctx = await triageContext(issueId)
  if (ctx.memberIds.length === 0)
    throw new ConflictError('This issue has no reports to send to Jira.')
  if (!(await mayExport(user, ctx))) {
    throw new ForbiddenError('You can make triage decisions here but not send this issue to Jira.')
  }
  return { access, ctx, connection: await connectionFor(access.organisationId) }
}

async function triageIssueFields(ctx: TriageJiraContext, c: JiraConnection) {
  const [issue, bugs, assessment] = await Promise.all([
    prisma.triageIssue.findUniqueOrThrow({
      where: { id: ctx.issue.id },
      // summary and rootCause hold a person's text or an ACCEPTED suggestion
      // only (schema); PROPOSED AI text lives in TriageRecommendation.
      select: { id: true, reference: true, title: true, summary: true, rootCause: true },
    }),
    prisma.bug.findMany({
      where: { id: { in: ctx.memberIds }, deletedAt: null },
      orderBy: { createdAt: 'asc' },
      // No reporter, comments or internal notes: only the report's substance.
      select: {
        id: true,
        reference: true,
        title: true,
        preCondition: true,
        stepsToReproduce: true,
        expectedResult: true,
        actualResult: true,
        ...ENVIRONMENT_SELECT,
        attachments: ATTACHMENT_SELECT,
      },
    }),
    assessOne(ctx.issue.projectId, ctx.issue.id),
  ])
  const first = bugs[0]!
  const environments = [
    ...new Set(bugs.map((b) => environmentLines(b).join('; ')).filter(Boolean)),
  ].slice(0, MAX_LISTED)
  const reports = bugs
    .slice(0, MAX_LISTED)
    .map((b) => `- ${b.reference}: ${b.title} (${env.WEB_PUBLIC_URL}/app/bugs/${b.id})`)
  if (bugs.length > MAX_LISTED) reports.push(`- and ${bugs.length - MAX_LISTED} more`)
  const files = (await attachmentLinks(bugs.flatMap((b) => b.attachments))).slice(0, MAX_LISTED)

  const description = [
    section('Summary', issue.summary),
    section('Likely cause', issue.rootCause),
    section('Pre-condition', first.preCondition),
    section('Steps to reproduce', first.stepsToReproduce),
    section('Expected result', first.expectedResult),
    section('Actual result', first.actualResult),
    section('Environments', environments.join('\n')),
    section('Reports', reports.join('\n')),
    attachmentsSection(files),
    `Triage issue ${issue.reference}: ${env.WEB_PUBLIC_URL}/app/triage/${issue.id}`,
  ]
    .filter(Boolean)
    .join('\n')

  return {
    project: { key: c.projectKey },
    issuetype: { name: c.issueType },
    summary: `[${issue.reference}] ${issue.title}`.replace(/\s+/g, ' ').slice(0, 255),
    description: description.slice(0, 30_000),
    priority: { name: TRIAGE_PRIORITY[assessment.effective.priority] },
  }
}

/** Puts `key` on every live member that has no Jira row yet (or a failed one). */
async function writeKeyOnMembers(
  tx: Prisma.TransactionClient,
  memberIds: string[],
  created: Created,
  remote: Partial<RemoteFacts> = {},
) {
  const data = { status: ExternalIssueStatus.EXPORTED, ...created, lastError: null, ...remote }
  await tx.bugExternalIssue.updateMany({
    where: { bugId: { in: memberIds }, provider: JIRA, status: ExternalIssueStatus.FAILED },
    data,
  })
  await tx.bugExternalIssue.createMany({
    data: memberIds.map((bugId) => ({ bugId, provider: JIRA, ...data })),
    skipDuplicates: true,
  })
}

/** POST /bug-tracker/triage-issues/:id/export */
export async function exportTriageIssue(
  user: Express.AuthenticatedUser,
  issueId: string,
): Promise<TriageJiraView> {
  const { access, ctx, connection: c } = await authorizeTriageExport(user, issueId)
  if (ctx.issueKey) throw new ConflictError(`This issue is already in Jira as ${ctx.issueKey}.`)
  const existing = await prisma.bugExternalIssue.findMany({
    where: { bugId: { in: ctx.memberIds }, provider: JIRA, status: ExternalIssueStatus.EXPORTED },
    select: { key: true },
  })
  const keys = [...new Set(existing.map((r) => r.key).filter(Boolean))]
  if (keys.length > 0) {
    throw new ConflictError(
      `Reports in this issue are already in Jira as ${keys.join(', ')}. Link one of them instead.`,
    )
  }

  // One create at a time: the earliest member's row is the claim.
  const first = ctx.memberIds[0]!
  await claim(first)
  const where = { bugId_provider: { bugId: first, provider: JIRA } }
  let created: Created
  try {
    created = await createJiraIssue(c, await triageIssueFields(ctx, c))
  } catch (e) {
    const error = e instanceof BadRequestError ? e.message : 'The export failed'
    await prisma.bugExternalIssue.update({
      where,
      data: { status: ExternalIssueStatus.FAILED, lastError: error },
    })
    throw new BadRequestError(error)
  }
  await prisma.$transaction(async (tx) => {
    await tx.bugExternalIssue.update({
      where,
      data: { status: ExternalIssueStatus.EXPORTED, ...created, lastError: null },
    })
    await writeKeyOnMembers(tx, ctx.memberIds, created)
    await tx.triageDecision.create({
      data: {
        projectId: ctx.issue.projectId,
        issueId,
        action: TriageDecisionAction.EXTERNAL_ISSUE,
        source: 'HUMAN',
        actorId: user.id,
        toValue: { provider: JIRA, key: created.key, event: 'created' },
      },
    })
  })
  return triageJiraView(access, issueId)
}

interface RemoteFacts {
  remoteStatus: string | null
  remoteCategory: RemoteCategory | null
  remoteResolvedAt: Date | null
  checkedAt: Date
  checkError: string | null
}

type Fetched =
  { ok: true; projectKey: string | null; facts: RemoteFacts } | { ok: false; error: string }

/** GET one issue's status on the connection's own site. Read only. */
async function fetchJiraIssue(c: JiraConnection, key: string): Promise<Fetched> {
  let res: { status: number; json: unknown }
  try {
    res = await callJira(
      c,
      `/rest/api/2/issue/${encodeURIComponent(key)}?fields=status,resolution,resolutiondate,project`,
      { method: 'GET' },
    )
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'Jira could not be reached' }
  }
  if (res.status === 404)
    return { ok: false, error: `Jira has no issue ${key} that this connection can see.` }
  if (res.status !== 200)
    return { ok: false, error: jiraMessage(res.status, res.json, c.projectKey) }
  const f = (res.json as { fields?: Record<string, unknown> } | null)?.fields ?? {}
  const status = f.status as { name?: unknown; statusCategory?: { key?: unknown } } | undefined
  const category = status?.statusCategory?.key
  const resolved = typeof f.resolutiondate === 'string' ? new Date(f.resolutiondate) : null
  const project = (f.project as { key?: unknown } | undefined)?.key
  return {
    ok: true,
    projectKey: typeof project === 'string' ? project : null,
    facts: {
      remoteStatus: typeof status?.name === 'string' ? status.name.slice(0, 60) : null,
      remoteCategory: asCategory(category),
      remoteResolvedAt: resolved && !Number.isNaN(resolved.getTime()) ? resolved : null,
      checkedAt: new Date(),
      checkError: null,
    },
  }
}

/** POST /bug-tracker/triage-issues/:id/link */
export async function linkTriageIssue(
  user: Express.AuthenticatedUser,
  issueId: string,
  key: string,
): Promise<TriageJiraView> {
  const { access, ctx, connection: c } = await authorizeTriageExport(user, issueId)
  if (ctx.issueKey && ctx.issueKey !== key) {
    throw new ConflictError(`This issue is already in Jira as ${ctx.issueKey}.`)
  }
  const fetched = await fetchJiraIssue(c, key)
  if (!fetched.ok) throw new BadRequestError(fetched.error)
  if (fetched.projectKey !== c.projectKey) {
    throw new BadRequestError(
      `${key} is in project ${fetched.projectKey ?? 'unknown'}, but this connection files into ${c.projectKey}.`,
    )
  }
  const created: Created = { key, externalId: null, url: `${c.siteUrl}/browse/${key}` }
  await prisma.$transaction(async (tx) => {
    // Members already holding a different key keep it (shown per report).
    await writeKeyOnMembers(tx, ctx.memberIds, created, fetched.facts)
    await tx.bugExternalIssue.updateMany({
      where: { ...sameJiraIssue(key, access.organisationId) },
      data: fetched.facts,
    })
    await tx.triageDecision.create({
      data: {
        projectId: ctx.issue.projectId,
        issueId,
        action: TriageDecisionAction.EXTERNAL_ISSUE,
        source: 'HUMAN',
        actorId: user.id,
        toValue: { provider: JIRA, key, event: 'linked', remoteStatus: fetched.facts.remoteStatus },
      },
    })
  })
  return triageJiraView(access, issueId)
}

/** Rows that point at the same Jira issue: same key, bugs of the same organisation (one connection). */
function sameJiraIssue(key: string, organisationId: string) {
  return {
    key,
    provider: JIRA,
    status: ExternalIssueStatus.EXPORTED,
    bug: { project: { organisationId } },
  } satisfies Prisma.BugExternalIssueWhereInput
}

/**
 * Refresh one key: claim it (at most one check per key per window), GET it,
 * store the result on every row with that key, and record "resolved" /
 * "reopened" on the issue only when the category crosses Done. Never inside a
 * transaction while Jira is called; never changes a triage or bug status.
 */
async function refreshKey(
  c: JiraConnection,
  ctx: TriageJiraContext,
  organisationId: string,
  key: string,
  olderThanMs: number,
): Promise<void> {
  const where = sameJiraIssue(key, organisationId)
  const before = await prisma.bugExternalIssue.findFirst({
    where,
    orderBy: { checkedAt: { sort: 'desc', nulls: 'last' } },
    select: { remoteCategory: true },
  })
  const now = new Date()
  const claimed = await prisma.bugExternalIssue.updateMany({
    where: {
      ...where,
      OR: [{ checkedAt: null }, { checkedAt: { lt: new Date(now.getTime() - olderThanMs) } }],
    },
    data: { checkedAt: now },
  })
  if (claimed.count === 0) return

  const fetched = await fetchJiraIssue(c, key)
  if (!fetched.ok) {
    await prisma.bugExternalIssue.updateMany({
      where,
      data: { checkedAt: now, checkError: fetched.error },
    })
    return
  }
  const was = before?.remoteCategory ?? null
  const is = fetched.facts.remoteCategory
  const event =
    was !== 'done' && is === 'done'
      ? 'resolved'
      : was === 'done' && is !== null && is !== 'done'
        ? 'reopened'
        : null
  await prisma.$transaction(async (tx) => {
    await tx.bugExternalIssue.updateMany({ where, data: fetched.facts })
    if (event) {
      await tx.triageDecision.create({
        data: {
          projectId: ctx.issue.projectId,
          issueId: ctx.issue.id,
          action: TriageDecisionAction.EXTERNAL_ISSUE,
          source: 'SYSTEM',
          actorId: null,
          toValue: { provider: JIRA, key, event, remoteStatus: fetched.facts.remoteStatus },
        },
      })
    }
  })
}

async function checkKeys(ctx: TriageJiraContext, organisationId: string, olderThanMs: number) {
  const c = await connectionFor(organisationId)
  // Members that joined after the create/link get the issue's key first.
  if (ctx.issueKey) {
    const template = await prisma.bugExternalIssue.findFirst({
      where: sameJiraIssue(ctx.issueKey, organisationId),
      select: { externalId: true, url: true },
    })
    if (template) {
      await prisma.bugExternalIssue.createMany({
        data: ctx.memberIds.map((bugId) => ({
          bugId,
          provider: JIRA,
          status: ExternalIssueStatus.EXPORTED,
          key: ctx.issueKey,
          ...template,
        })),
        skipDuplicates: true,
      })
    }
  }
  const rows = await prisma.bugExternalIssue.findMany({
    where: { bugId: { in: ctx.memberIds }, provider: JIRA, status: ExternalIssueStatus.EXPORTED },
    select: { key: true },
  })
  const keys = [...new Set(rows.map((r) => r.key).filter((k): k is string => k !== null))]
  for (const key of keys.slice(0, MAX_KEYS_CHECKED)) {
    await refreshKey(c, ctx, organisationId, key, olderThanMs)
  }
}

/** POST /bug-tracker/triage-issues/:id/check: anyone who reads the issue, with a connection. */
export async function checkTriageIssue(
  user: Express.AuthenticatedUser,
  issueId: string,
): Promise<TriageJiraView> {
  const access = await issueAccessFor(user, issueId, 'triage.read')
  await checkKeys(await triageContext(issueId), access.organisationId, CHECK_COOLDOWN_MS)
  return triageJiraView(access, issueId)
}

/**
 * Lazy refresh when a manager opens the issue (P4N's read model calls it):
 * when a key's last check is over 6 h old, check it in the background. The
 * claim inside refreshKey keeps it to one run per key. Returns at once; errors
 * are logged, never thrown at the reader.
 */
export function maybeRefreshJira(access: ProjectAccess, core: IssueDetailCore): void {
  const cutoff = Date.now() - LAZY_CHECK_MS
  const stale = core.externalIssues.some(
    (e) =>
      e.status === ExternalIssueStatus.EXPORTED &&
      e.key &&
      (!e.checkedAt || e.checkedAt.getTime() < cutoff),
  )
  if (!stale) return
  void (async () => {
    const connected = await prisma.bugTrackerConnection.count({
      where: { organisationId: access.organisationId },
    })
    if (connected > 0)
      await checkKeys(await triageContext(core.issue.id), access.organisationId, LAZY_CHECK_MS)
  })().catch((err: unknown) =>
    logger.error({ err, issueId: core.issue.id }, 'Triage Jira check failed'),
  )
}

/**
 * §2.4: when another live report of the bug's triage issue is already in
 * Jira, put that key on this bug (no Jira call). Null when there is none.
 */
export async function linkToSibling(bugId: string) {
  const member = await prisma.triageIssueReport.findUnique({
    where: { bugId },
    select: { issueId: true },
  })
  if (!member) return null
  const own = await prisma.bugExternalIssue.findUnique({
    where: { bugId_provider: { bugId, provider: JIRA } },
    select: { status: true },
  })
  // Already exported or in flight: the existing claim answers.
  if (own && own.status !== ExternalIssueStatus.FAILED) return null
  const ctx = await triageContext(member.issueId)
  const siblings = await prisma.bugExternalIssue.findMany({
    where: {
      bugId: { in: ctx.memberIds.filter((id) => id !== bugId) },
      provider: JIRA,
      status: ExternalIssueStatus.EXPORTED,
      key: { not: null },
    },
    select: { bugId: true, key: true, url: true, externalId: true },
  })
  if (siblings.length === 0) return null
  const order = new Map(ctx.memberIds.map((id, i) => [id, i]))
  siblings.sort((a, b) => order.get(a.bugId)! - order.get(b.bugId)!)
  const pick = siblings.find((s) => s.key === ctx.issueKey) ?? siblings[0]!
  const data = {
    status: ExternalIssueStatus.EXPORTED,
    key: pick.key,
    url: pick.url,
    externalId: pick.externalId,
    lastError: null,
  }
  return prisma.bugExternalIssue.upsert({
    where: { bugId_provider: { bugId, provider: JIRA } },
    create: { bugId, provider: JIRA, ...data },
    update: data,
    select: issueSelect,
  })
}
