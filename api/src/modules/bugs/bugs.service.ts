import {
  type Prisma,
  BugStatus,
  type BugSeverity,
  AssignmentStatus,
  ExecutionReviewStatus,
  TestCaseResult,
  Role,
} from '@prisma/client'
import { prisma } from '../../lib/prisma.js'
import { NotFoundError, ForbiddenError, BadRequestError, ConflictError } from '../../lib/errors.js'
import { buildMeta, buildOrderBy, toSkipTake } from '../../lib/pagination.js'
import { bugScope } from '../../lib/access/scopes.js'
import { teamOwnerIds } from '../../lib/access/team.js'
import { searchTerms } from '../../lib/search.js'
import { isAdminSide } from '../../middleware/authorize.js'
import {
  bugRelations,
  projectRelations,
  reporterKeepsBugs,
  STAFF_ACCOUNT,
  type RelationSet,
} from '../../lib/access/relations.js'
import {
  authorize,
  can,
  bugActors,
  allowedTransitions,
  canTransition,
  canReporterDelete,
  canReporterEdit,
} from '../../lib/access/policy.js'
import { nextReference } from '../../lib/reference.js'
import { createNotification, createNotifications } from '../notifications/notifications.service.js'
import { assertProfileMayFile, refreshTesterAggregates } from '../testers/testers.service.js'
import { createDownloadUrl } from '../../lib/storage.js'
import { onBugStatusChanged } from '../triage/lifecycle/hooks.js'
import { onTestReportCreated } from '../triage/regression/index.js'
import {
  assertBuildOpen,
  resolveBuildId,
  isProjectOpenForWork,
} from '../projects/projects.service.js'
import { BUG_SORT_FIELDS, OPEN_BUG_STATUSES, type ListBugsQuery } from './bugs.schema.js'

const bugSelect = {
  /**
   * The client's own extra answers (§39), ordered as the form asked them.
   *
   * In `bugSelect` rather than only the detail read, so the create response,
   * the list and the detail all carry them — a caller should never have to
   * know which read happens to include the answers.
   */
  customValues: {
    select: {
      value: true,
      field: { select: { id: true, name: true, type: true, options: true, position: true } },
    },
    orderBy: { field: { position: 'asc' } },
  },
  id: true,
  reference: true,
  title: true,
  description: true,
  preCondition: true,
  stepsToReproduce: true,
  expectedResult: true,
  actualResult: true,
  severity: true,
  status: true,
  reproducibility: true,
  occurrence: true,
  outOf: true,
  videoUrl: true,
  type: true,
  featureId: true,
  feature: { select: { id: true, name: true } },
  deviceModel: true,
  osName: true,
  osVersion: true,
  browser: true,
  appVersion: true,
  networkType: true,
  duplicateOfId: true,
  triagedAt: true,
  resolvedAt: true,
  createdAt: true,
  updatedAt: true,
  project: { select: { id: true, reference: true, title: true, organisationId: true } },
  /*
    Named, not just referenced by id. A project's bug list is readable across
    every build on it, and on a project carrying ninety-nine builds a row that
    cannot say which one it belongs to is barely a row at all.
  */
  build: { select: { id: true, name: true } },
  reportedBy: {
    select: {
      id: true,
      firstName: true,
      lastName: true,
      email: true,
      /* Their picture, so a list of defects can show who filed each one. */
      avatarFileId: true,
      testerProfile: { select: { countryCode: true } },
    },
  },
  _count: { select: { attachments: true, comments: true } },
} satisfies Prisma.BugSelect

/**
 * `bugSelect` with the comment count this reader may see. Internal notes are hidden from the
 * customer and the tester, but the count still had them: a customer's list (and their report
 * download's Comments column) said 3 where the bug showed 1.
 */
function bugSelectFor(seesInternal: boolean) {
  return seesInternal
    ? bugSelect
    : {
        ...bugSelect,
        _count: { select: { attachments: true, comments: { where: { isInternal: false } } } },
      }
}

/** True when the only thing granting access is having reported it. */
function isReporterOnly(relations: RelationSet): boolean {
  return (
    relations.has('bug:reporter') &&
    !relations.has('platform:admin') &&
    !relations.has('platform:subadmin') &&
    !relations.has('project:manager')
  )
}

// ─── Read ────────────────────────────────────────────────────────────────────

/**
 * Removes the reporter's email address for anyone who is not admin-side.
 *
 * A customer needs to know WHO filed a bug — the name and country are on the
 * row — but a direct address serves no reporting purpose and lets a client
 * contact the crowd off-platform. Applied at every read that returns a bug so
 * the list, the detail and the create response cannot disagree; the CSV export
 * drops the same column for the same reason.
 */
function maskReporter<T extends { reportedBy: { email: string } | null }>(
  user: Express.AuthenticatedUser,
  bug: T,
): T {
  if (isAdminSide(user) || !bug.reportedBy) return bug
  const { email: _omit, ...reportedBy } = bug.reportedBy
  return { ...bug, reportedBy }
}

export async function listBugs(user: Express.AuthenticatedUser, query: ListBugsQuery) {
  const where: Prisma.BugWhereInput = {
    deletedAt: null,
    ...bugScope(user),
    ...(query.projectId ? { projectId: query.projectId } : {}),
    ...(query.buildId ? { buildId: query.buildId } : {}),
    ...(query.buildIds?.length ? { buildId: { in: query.buildIds } } : {}),
    ...(query.status
      ? { status: query.status }
      : query.open
        ? { status: { in: OPEN_BUG_STATUSES } }
        : {}),
    ...(query.severity ? { severity: query.severity } : {}),
    ...(query.type ? { type: query.type } : {}),
    ...(query.featureId ? { featureId: query.featureId } : {}),
    ...(query.reportedById ? { reportedById: query.reportedById } : {}),
    ...(query.excludeReportedById ? { reportedById: { not: query.excludeReportedById } } : {}),
    ...(query.startDate || query.endDate
      ? {
          createdAt: {
            ...(query.startDate ? { gte: query.startDate } : {}),
            ...(query.endDate ? { lte: query.endDate } : {}),
          },
        }
      : {}),
    /**
     * Every word must match somewhere — the title, reference or description,
     * or the reporter's NAME.
     *
     * The name is searchable because it is already shown: a customer sees who
     * reported each bug and wanted to find one tester's reports. The reporter's
     * EMAIL is deliberately not in this list. `maskReporter` hides it from
     * anyone who is not admin-side, and a search that matched it would undo
     * that — typing a guessed address and seeing whether any bug came back is a
     * lookup, however the results are then displayed.
     *
     * Splitting into words rather than matching the whole string means a full
     * name ("devi madduri") finds a bug whose reporter's first and last name
     * live in separate columns. Anything the old whole-string match found, this
     * still finds: a phrase present in one column has every one of its words
     * present in that column.
     */
    ...(searchTerms(query.search).length > 0
      ? {
          AND: searchTerms(query.search).map((term) => ({
            OR: [
              { title: { contains: term, mode: 'insensitive' as const } },
              { reference: { contains: term, mode: 'insensitive' as const } },
              { description: { contains: term, mode: 'insensitive' as const } },
              { reportedBy: { firstName: { contains: term, mode: 'insensitive' as const } } },
              { reportedBy: { lastName: { contains: term, mode: 'insensitive' as const } } },
            ],
          })),
        }
      : {}),
  }

  const [items, total] = await Promise.all([
    prisma.bug.findMany({
      where,
      // Only staff read internal notes (`bug.comment_internal`), so only they count them.
      select: bugSelectFor(isAdminSide(user)),
      // BugSeverity is declared CRITICAL first and Postgres sorts an enum in declared order, so
      // "Severity, descending" (the pages' default order) listed Low bugs first. Descending
      // severity means the most severe first.
      orderBy:
        query.sort === 'severity'
          ? { severity: query.order === 'desc' ? 'asc' : 'desc' }
          : buildOrderBy(query.sort, query.order, BUG_SORT_FIELDS, 'createdAt'),
      ...toSkipTake(query),
    }),
    prisma.bug.count({ where }),
  ])

  return { items: items.map((bug) => maskReporter(user, bug)), meta: buildMeta(query, total) }
}

export async function getBug(user: Express.AuthenticatedUser, id: string) {
  const resolved = await bugRelations(user, id)
  if (!resolved) throw new NotFoundError('Bug')

  const { relations } = resolved
  // 404 rather than 403 — a 403 would confirm the bug exists.
  if (!can(user, 'bug.read', relations)) throw new NotFoundError('Bug')

  const seesInternal = can(user, 'bug.comment_internal', relations)

  const bug = await prisma.bug.findFirst({
    where: { id, deletedAt: null },
    select: {
      ...bugSelectFor(seesInternal),
      attachments: {
        select: {
          id: true,
          caption: true,
          createdAt: true,
          file: {
            select: {
              id: true,
              originalName: true,
              mimeType: true,
              sizeBytes: true,
              storageKey: true,
              isComplete: true,
            },
          },
        },
      },
      comments: {
        where: seesInternal ? {} : { isInternal: false },
        select: {
          id: true,
          body: true,
          isInternal: true,
          createdAt: true,
          author: { select: { id: true, firstName: true, lastName: true, role: true } },
        },
        orderBy: { createdAt: 'asc' },
      },
      statusHistory: {
        select: {
          id: true,
          fromStatus: true,
          toStatus: true,
          note: true,
          createdAt: true,
          changedBy: { select: { id: true, firstName: true, lastName: true } },
        },
        orderBy: { createdAt: 'asc' },
      },
      duplicateOf: { select: { id: true, reference: true, title: true, status: true } },
    },
  })

  if (!bug) throw new NotFoundError('Bug')

  /**
   * Attachments are private objects; hand back short-lived signed URLs.
   *
   * `downloadUrl` is null when the bytes are not in the bucket. 4,377 of the
   * migrated screenshots were pruned from the old GoDaddy host before anyone
   * could copy them, and their rows survive as `isComplete: false` — the only
   * remaining evidence that a tester attached something.
   *
   * Signing a key that holds no object does not fail here; it fails in the
   * browser, and it fails as AWS's own XML. Worse, this bucket's role has no
   * `s3:ListBucket`, so S3 masks the missing key as `AccessDenied` — a reader
   * clicking a screenshot got an authorization error about a role ARN, which
   * says nothing true about what happened. A null tells the caller to render
   * the file as gone, which is what it is.
   */
  const attachments = await Promise.all(
    bug.attachments.map(async (a) => ({
      id: a.id,
      caption: a.caption,
      createdAt: a.createdAt,
      file: {
        id: a.file.id,
        originalName: a.file.originalName,
        mimeType: a.file.mimeType,
        sizeBytes: a.file.sizeBytes,
        downloadUrl: a.file.isComplete
          ? await createDownloadUrl(a.file.storageKey, a.file.originalName)
          : null,
      },
    })),
  )

  /**
   * Tell the client exactly what this user may do next.
   *
   * Without this every frontend re-implements the transition matrix and they
   * drift — the tester portal offers "Verify" on a bug the API will refuse.
   */
  const actors = bugActors(relations)
  const reporterOnly = isReporterOnly(relations)
  const canChangeStatus = can(user, 'bug.change_status', relations)

  /*
    The original, only when this reader could open it. It was always returned, so a tester saw
    the reference and title of another tester's report (a link that 404s), and every portal
    linked to an original that had since been withdrawn. The pages already say both cases in
    words when this is null.
  */
  const original = bug.duplicateOf ? await bugRelations(user, bug.duplicateOf.id) : null
  const duplicateOf = original && can(user, 'bug.read', original.relations) ? bug.duplicateOf : null

  return {
    ...maskReporter(user, bug),
    duplicateOf,
    attachments,
    capabilities: {
      canEdit: can(user, 'bug.update', relations) && (!reporterOnly || canReporterEdit(bug.status)),
      canDelete:
        can(user, 'bug.delete', relations) && (!reporterOnly || canReporterDelete(bug.status)),
      canComment: can(user, 'bug.comment', relations),
      canCommentInternally: seesInternal,
      canAttach: can(user, 'bug.attach', relations),
      // Severity is written through the status move, so it needs that permission too: a
      // sub-admin with only bug.read was offered "Edit" and then refused.
      canChangeSeverity: canChangeStatus && actors.includes('platform'),
      availableTransitions: canChangeStatus ? allowedTransitions(bug.status, actors) : [],
    },
  }
}

// ─── Create ──────────────────────────────────────────────────────────────────

/**
 * How a CHECKBOX answer packs several choices into one string.
 *
 * A newline, because no option label can contain one — the API caps an option
 * at 120 trimmed characters of single-line text. A comma would collide with
 * option labels that legitimately contain commas.
 */
const NEWLINE = String.fromCharCode(10)

/**
 * Turns submitted answers into rows, or refuses them.
 *
 * Everything is checked against the build's own field list: an id that is not
 * one of this build's fields is rejected outright, a required field with no
 * answer is rejected, and a choice field's answer must be one of its options.
 * CHECKBOX answers arrive newline-joined (see the schema note) so each part is
 * checked separately.
 */
async function resolveCustomValues(
  buildId: string,
  answers: { fieldId: string; value: string }[] | undefined,
): Promise<{ fieldId: string; value: string }[]> {
  const build = await prisma.build.findUnique({
    where: { id: buildId },
    select: { bugCustomizationEnabled: true },
  })
  if (!build?.bugCustomizationEnabled) return []

  const fields = await prisma.bugCustomField.findMany({
    where: { buildId },
    select: { id: true, name: true, type: true, options: true, isRequired: true },
  })
  if (fields.length === 0) return []

  const submitted = new Map((answers ?? []).map((a) => [a.fieldId, a.value.trim()]))

  // An answer for a field that is not on this build is a malformed request,
  // not something to quietly drop.
  for (const fieldId of submitted.keys()) {
    if (!fields.some((f) => f.id === fieldId)) {
      throw new BadRequestError('One or more answers do not belong to this build')
    }
  }

  const rows: { fieldId: string; value: string }[] = []
  for (const field of fields) {
    const value = submitted.get(field.id) ?? ''
    if (!value) {
      if (field.isRequired) throw new BadRequestError(`"${field.name}" is required`)
      continue
    }
    if (field.options.length > 0) {
      const parts = value
        .split(NEWLINE)
        .map((v) => v.trim())
        .filter(Boolean)
      const unknown = parts.find((v) => !field.options.includes(v))
      if (unknown) throw new BadRequestError(`"${unknown}" is not an option for "${field.name}"`)
    }
    rows.push({ fieldId: field.id, value })
  }
  return rows
}

export async function createBug(
  user: Express.AuthenticatedUser,
  input: Record<string, unknown> & {
    projectId: string
    buildId?: string
    attachmentFileIds: string[]
    customAnswers?: { fieldId: string; value: string }[]
    testCaseId?: string
  },
) {
  const {
    projectId,
    buildId: requestedBuildId,
    attachmentFileIds,
    customAnswers,
    testCaseId,
    ...data
  } = input

  const resolved = await projectRelations(user, projectId)
  if (!resolved) throw new NotFoundError('Project')

  // Only a tester with an accepted/active assignment may log a defect.
  authorize(user, 'bug.create', resolved.relations)

  // Same rule as tester assignment — see `isProjectOpenForWork`. A paused or
  // unapproved project takes neither testers nor reports.
  if (!isProjectOpenForWork(resolved.project.status)) {
    throw new ConflictError('This project is not currently accepting bug reports')
  }

  const buildId = await resolveBuildId(projectId, requestedBuildId)

  // `bug.create` only ever comes from `project:tester_active`, i.e. the
  // caller is a tester active on SOME build of this project — but that does
  // not mean THIS build. A tester can now hold several assignment rows on
  // one project, so the specific build being written to needs its own,
  // separate check: an accepted/active row for exactly this `buildId`.
  const activeOnThisBuild = await prisma.projectAssignment.findFirst({
    where: {
      projectId,
      buildId,
      testerId: user.id,
      status: { in: [AssignmentStatus.ACCEPTED, AssignmentStatus.ACTIVE] },
    },
    select: { id: true },
  })
  if (!activeOnThisBuild) {
    throw new ForbiddenError('You are not assigned to that build')
  }
  await assertBuildOpen(buildId, 'bug reports')

  // The roster row outlives the profile it was given to: a tester an admin
  // sent back to PENDING still holds it. Only an ACTIVE profile files bugs
  // (owner decision, round 9 question 18), as only one may accept work.
  await assertProfileMayFile(user.id, 'bugs')

  if (attachmentFileIds.length > 0) {
    const files = await prisma.fileObject.findMany({
      where: { id: { in: attachmentFileIds }, uploadedById: user.id, isComplete: true },
      select: { id: true },
    })
    if (files.length !== attachmentFileIds.length) {
      throw new BadRequestError('One or more attachments are missing or not finished uploading')
    }
  }

  if (typeof data.featureId === 'string') {
    const feature = await prisma.feature.findFirst({
      where: { id: data.featureId, projectId, buildId },
      select: { id: true },
    })
    if (!feature) throw new BadRequestError('That feature does not belong to this build')
  }

  /**
   * The client's own extra questions for this build (§39).
   *
   * Validated against the build's field definitions rather than trusted: a
   * hand-built request could otherwise answer a field belonging to another
   * build, invent a field id, or put a value outside a dropdown's options.
   * Skipped entirely when the build has customisation switched off, so
   * turning it off really does stop new answers being recorded.
   */
  const customValues = await resolveCustomValues(buildId, customAnswers)

  // A bug filed from a test case is that case's failed execution.
  if (testCaseId) {
    const assigned = await prisma.testCaseAssignment.findFirst({
      where: { testerId: user.id, testCase: { id: testCaseId, buildId, deletedAt: null } },
      select: { id: true },
    })
    if (!assigned) throw new BadRequestError('That test case is not assigned to you on this build')
  }

  const bug = await prisma.bug.create({
    data: {
      ...(data as Prisma.BugCreateInput),
      ...(customValues.length > 0 ? { customValues: { create: customValues } } : {}),
      ...(testCaseId
        ? {
            testReports: {
              create: {
                result: TestCaseResult.FAIL,
                testCase: { connect: { id: testCaseId } },
                build: { connect: { id: buildId } },
                tester: { connect: { id: user.id } },
              },
            },
          }
        : {}),
      reference: await nextReference('bug'),
      project: { connect: { id: projectId } },
      build: { connect: { id: buildId } },
      reportedBy: { connect: { id: user.id } },
      status: BugStatus.NEW,
      ...(attachmentFileIds.length > 0
        ? { attachments: { create: attachmentFileIds.map((fileId) => ({ fileId })) } }
        : {}),
      statusHistory: {
        create: {
          changedById: user.id,
          fromStatus: null,
          toStatus: BugStatus.NEW,
          note: 'Reported',
        },
      },
    },
    select: bugSelect,
  })

  if (testCaseId) {
    // The FAIL execution written above is a test run like any other, so triage hears of it as it
    // does from POST /test-cases/:id/reports. "Failed — file a bug" is the usual way a retest
    // fails, and that failure used to reach nobody.
    const execution = await prisma.testReport.findFirst({
      where: { linkedBugId: bug.id, testCaseId },
      select: { id: true },
    })
    if (execution) onTestReportCreated(execution.id)
  }

  await refreshTesterAggregates(user.id)
  await notifyProjectSide(projectId, resolved.project.organisationId, {
    type: 'BUG_REPORTED',
    title: `${bug.severity} bug reported on "${bug.project.title}"`,
    body: bug.title,
    link: `/app/bugs/${bug.id}`,
    projectId,
  })

  return maskReporter(user, bug)
}

/** Fan-out to the customer's owners and the project's managers. */
async function notifyProjectSide(
  projectId: string,
  organisationId: string,
  payload: Parameters<typeof createNotifications>[1],
  excludeUserId?: string,
) {
  const [owners, managers] = await Promise.all([
    teamOwnerIds(organisationId),
    prisma.managerAssignment.findMany({
      where: { projectId, manager: STAFF_ACCOUNT },
      select: { managerId: true },
    }),
  ])

  const recipients = [...owners, ...managers.map((m) => m.managerId)].filter(
    (id) => id !== excludeUserId,
  )

  await createNotifications(recipients, payload)
}

// ─── Update content ──────────────────────────────────────────────────────────

export async function updateBug(
  user: Express.AuthenticatedUser,
  id: string,
  input: Record<string, unknown>,
) {
  const resolved = await bugRelations(user, id)
  if (!resolved) throw new NotFoundError('Bug')

  const { relations, bug } = resolved
  if (!can(user, 'bug.read', relations)) throw new NotFoundError('Bug')
  authorize(user, 'bug.update', relations)

  // A reporter may correct their own report only before anyone has acted on it.
  if (isReporterOnly(relations) && !canReporterEdit(bug.status as BugStatus)) {
    throw new ForbiddenError(
      'This report has already been triaged and can no longer be edited. Add a comment instead.',
    )
  }

  if (typeof input.featureId === 'string') {
    const feature = await prisma.feature.findFirst({
      where: { id: input.featureId, projectId: bug.projectId, buildId: bug.buildId },
      select: { id: true },
    })
    if (!feature) throw new BadRequestError('That feature does not belong to this build')
  }

  const updated = await prisma.bug.update({
    where: { id },
    data: input,
    select: bugSelectFor(isAdminSide(user)),
  })
  return maskReporter(user, updated)
}

// ─── Status change ───────────────────────────────────────────────────────────

const RESOLVED_STATUSES: BugStatus[] = [
  BugStatus.FIXED,
  BugStatus.VERIFIED,
  BugStatus.WONT_FIX,
  BugStatus.REJECTED,
  BugStatus.DUPLICATE,
  BugStatus.FEATURE_REQUEST,
]

/**
 * The bug columns a status write sets, the same for every writer: the status (when one is given), when it was
 * first triaged, and the resolution time (cleared when a bug comes back to life).
 *
 * Only an actual move touches the timestamps. A severity correction or a duplicate link on a bug fixed last
 * month used to rewrite `resolvedAt` to now, so the bug page and the build report dated the fix to the edit.
 */
function statusFields(current: BugStatus, next: BugStatus | undefined) {
  if (!next || next === current) return {}
  return {
    status: next,
    ...(current === BugStatus.NEW ? { triagedAt: new Date() } : {}),
    resolvedAt: RESOLVED_STATUSES.includes(next) ? new Date() : null,
    // A bug that is no longer a duplicate duplicates nothing: the link used to stay unless the customer
    // ticked "clear duplicate", and the tester page kept saying "duplicate of" (owner decision).
    ...(current === BugStatus.DUPLICATE ? { duplicateOfId: null } : {}),
  }
}

/**
 * The checks a status change makes before it writes (read access, the
 * permission, severity is platform-only, the transition matrix for this
 * person, the duplicate target). Throws the same refusals changeBugStatus
 * shows. Triage's "link as duplicate" runs these, then writes the move
 * inside its own transaction with moveBugStatusInTx.
 */
export async function checkStatusChange(
  user: Express.AuthenticatedUser,
  id: string,
  input: { status?: BugStatus; severity?: BugSeverity; duplicateOfId?: string | null },
) {
  const resolved = await bugRelations(user, id)
  if (!resolved) throw new NotFoundError('Bug')

  const { relations, bug } = resolved
  if (!can(user, 'bug.read', relations)) throw new NotFoundError('Bug')
  authorize(user, 'bug.change_status', relations)

  const current = bug.status as BugStatus
  const actors = bugActors(relations)

  // Severity is a triage judgement, not a customer one.
  if (input.severity !== undefined && !actors.includes('platform')) {
    throw new ForbiddenError('Only an administrator or project manager can change severity')
  }

  if (input.status && input.status !== current && !canTransition(current, input.status, actors)) {
    const allowed = allowedTransitions(current, actors)
    throw new ConflictError(
      allowed.length > 0
        ? `Cannot move this bug from ${current} to ${input.status}. Available: ${allowed.join(', ')}.`
        : `You cannot change the status of a bug that is ${current}.`,
    )
  }

  /*
    The link belongs to the DUPLICATE status, and only someone who may mark a duplicate may set or
    re-point it. `{ duplicateOfId: null }` with no status passed every check above, so a reporter
    could unlink their own bug from its original while it stayed DUPLICATE, and any caller could
    pin a link on a bug that is not a duplicate at all.
  */
  if (input.duplicateOfId !== undefined) {
    const next = input.status ?? current
    if (next === BugStatus.DUPLICATE) {
      if (input.duplicateOfId === null) {
        throw new BadRequestError('A duplicate must name the bug it duplicates')
      }
      if (!actors.includes('platform') && !actors.includes('customer')) {
        throw new ForbiddenError('You cannot change which bug this one duplicates')
      }
    } else if (input.duplicateOfId !== null) {
      throw new BadRequestError('Only a bug marked as a duplicate can name the bug it duplicates')
    }
  }

  // The original as an id; a reference is looked up on this bug's own project.
  let duplicateOfId = input.duplicateOfId
  if (input.duplicateOfId) {
    const select = { id: true, projectId: true, duplicateOfId: true } as const
    const target =
      (await prisma.bug.findFirst({
        where: { id: input.duplicateOfId, deletedAt: null },
        select,
      })) ??
      (await prisma.bug.findFirst({
        where: {
          projectId: bug.projectId,
          reference: { equals: input.duplicateOfId, mode: 'insensitive' },
          deletedAt: null,
        },
        select,
      }))
    if (target?.id === id) throw new BadRequestError('A bug cannot duplicate itself')
    if (!target) throw new BadRequestError('The bug it duplicates does not exist')
    if (target.projectId !== bug.projectId) {
      throw new BadRequestError('A duplicate must be on the same project')
    }
    // Two bugs marked duplicates of each other leave neither as the original.
    if (target.duplicateOfId === id) {
      throw new BadRequestError('That bug is already marked a duplicate of this one')
    }
    duplicateOfId = target.id
  }
  return { bug, current, actors, duplicateOfId }
}

/**
 * The single entry point for moving a bug through its lifecycle.
 *
 * Replaces the old admin-only `triage`: a customer marking a defect fixed and
 * an admin confirming one are the same operation, differing only in which
 * transitions each is permitted. See the matrix in access/policy.ts.
 */
export async function changeBugStatus(
  user: Express.AuthenticatedUser,
  id: string,
  input: {
    status?: BugStatus
    severity?: BugSeverity
    duplicateOfId?: string | null
    note?: string
  },
) {
  const { bug, current, duplicateOfId } = await checkStatusChange(user, id, input)

  const updated = await prisma.$transaction(async (tx) => {
    const result = await tx.bug.update({
      where: { id },
      data: {
        ...(input.severity ? { severity: input.severity } : {}),
        ...(duplicateOfId !== undefined ? { duplicateOfId } : {}),
        // Last, so a move out of DUPLICATE clears the link whatever else was sent.
        ...statusFields(current, input.status),
      },
      select: bugSelectFor(isAdminSide(user)),
    })

    if (input.status && input.status !== current) {
      await tx.bugStatusHistory.create({
        data: {
          bugId: id,
          changedById: user.id,
          fromStatus: current,
          toStatus: input.status,
          note: input.note ?? null,
        },
      })
    }

    return result
  })

  // Accepted/rejected counts feed the tester's public profile.
  await refreshTesterAggregates(bug.reportedById)

  if (input.status && input.status !== current) {
    await notifyStatusMoved(
      { ...bug, reference: updated.reference },
      current,
      input.status,
      user.id,
      input.note,
    )
    onBugStatusChanged(id, current, input.status, user.id)
  }

  // A customer moves bugs too, and the reporter's address is not theirs to read (see `maskReporter`).
  return maskReporter(user, updated)
}

/** False once the reporter's account can no longer open the bug: they are not told about it either. */
async function reporterStillReads(bug: {
  reportedById: string
  organisationId: string
}): Promise<boolean> {
  const count = await prisma.user.count({
    where: { id: bug.reportedById, ...reporterKeepsBugs(bug.organisationId) },
  })
  return count > 0
}

/** Who hears about a status move. Shared by `changeBugStatus` and triage propagation. */
export async function notifyStatusMoved(
  bug: {
    id: string
    reference: string
    reportedById: string
    projectId: string
    organisationId: string
  },
  from: BugStatus,
  to: BugStatus,
  actorId: string,
  note?: string,
  metadata?: Record<string, string>,
  /** A bulk move: one email per person for the whole batch (see `createNotification`). */
  emailedInBatch?: Set<string>,
) {
  const label = to.toLowerCase().replace(/_/g, ' ')

  // The reporter always wants to know, unless they made the change.
  if (bug.reportedById !== actorId && (await reporterStillReads(bug))) {
    await createNotification({
      userId: bug.reportedById,
      type: 'BUG_STATUS_CHANGED',
      title: `${bug.reference} is now ${label}`,
      body: note,
      link: `/app/bugs/${bug.id}`,
      // A fix is the one state that needs the reporter to act.
      metadata: {
        from,
        to,
        needsVerification: to === BugStatus.FIXED,
        ...metadata,
      },
      emailedInBatch,
    })
  }

  // The customer side cares about verification and regressions.
  if (to === BugStatus.VERIFIED || to === BugStatus.REOPENED) {
    await notifyProjectSide(
      bug.projectId,
      bug.organisationId,
      {
        type: 'BUG_STATUS_CHANGED',
        title: `${bug.reference} is now ${label}`,
        body: note,
        link: `/app/bugs/${bug.id}`,
        ...(metadata ? { metadata } : {}),
        emailedInBatch,
      },
      actorId,
    )
  }
}

/**
 * One status move inside the caller's transaction, with the same timestamps
 * and history row `changeBugStatus` writes. The caller has already checked the
 * move against the matrix. Returns the history row id.
 */
export async function moveBugStatusInTx(
  tx: Prisma.TransactionClient,
  move: {
    bugId: string
    from: BugStatus
    to: BugStatus
    changedById: string
    note?: string | null
    duplicateOfId?: string
  },
): Promise<string> {
  await tx.bug.update({
    where: { id: move.bugId },
    data: {
      ...(move.duplicateOfId !== undefined ? { duplicateOfId: move.duplicateOfId } : {}),
      ...statusFields(move.from, move.to),
    },
  })
  const history = await tx.bugStatusHistory.create({
    data: {
      bugId: move.bugId,
      changedById: move.changedById,
      fromStatus: move.from,
      toStatus: move.to,
      note: move.note ?? null,
    },
    select: { id: true },
  })
  return history.id
}

/**
 * Bulk status change for a batch of bugs.
 *
 * Per-row checks against the transition matrix and the actor's relations —
 * one row that fails does NOT abort the batch; the response lists which ids
 * were updated and which were skipped, with a reason for the skips. This is
 * what makes a bulk operation survivable on a real queue where every row is
 * likely at a different stage of triage.
 *
 * Returns `{ updated: string[], skipped: { id: string, reason: string }[] }`.
 */
export async function bulkChangeBugStatus(
  user: Express.AuthenticatedUser,
  input: {
    ids: string[]
    status?: BugStatus
    severity?: BugSeverity
    note?: string
  },
): Promise<{ updated: string[]; skipped: { id: string; reason: string }[] }> {
  if (!input.status && !input.severity) {
    throw new BadRequestError('Provide at least one of status or severity')
  }

  const updated: string[] = []
  const skipped: { id: string; reason: string }[] = []
  // Every in-app notice is written, but each person gets one email for the batch.
  const emailedInBatch = new Set<string>()

  // Sequential rather than concurrent — the per-row auth check is cheap, but
  // hammering the transition matrix and aggregate refresh in parallel is a
  // recipe for surprising lock contention. 200 rows serialised is still
  // sub-second on a real Postgres.
  // Once per bug: a row sent twice was counted as moved twice.
  for (const id of new Set(input.ids)) {
    try {
      const resolved = await bugRelations(user, id)
      if (!resolved) {
        skipped.push({ id, reason: 'Bug not found' })
        continue
      }
      const { relations, bug } = resolved
      if (!can(user, 'bug.read', relations)) {
        skipped.push({ id, reason: 'Not found' })
        continue
      }
      authorize(user, 'bug.change_status', relations)

      const current = bug.status as BugStatus
      const actors = bugActors(relations)

      if (input.severity !== undefined && !actors.includes('platform')) {
        skipped.push({ id, reason: 'Only platform staff can change severity' })
        continue
      }

      // Nothing to do is a skip, as the bug list tells the reader: ten selected with four already
      // CONFIRMED used to report "10 moved", and so did a severity the bug already had.
      const moves = input.status !== undefined && input.status !== current
      const severityNow = input.severity
        ? (await prisma.bug.findUniqueOrThrow({ where: { id }, select: { severity: true } }))
            .severity
        : undefined
      if (!moves && input.severity === severityNow) {
        skipped.push({ id, reason: `Already ${input.status ?? input.severity}` })
        continue
      }

      if (input.status && input.status !== current) {
        if (!canTransition(current, input.status, actors)) {
          const allowed = allowedTransitions(current, actors)
          skipped.push({
            id,
            reason:
              allowed.length > 0
                ? `Cannot move from ${current} to ${input.status}`
                : `No transitions allowed from ${current}`,
          })
          continue
        }
      }

      const { reference } = await prisma.$transaction(async (tx) => {
        const row = await tx.bug.update({
          where: { id },
          data: {
            ...statusFields(current, input.status),
            ...(input.severity ? { severity: input.severity } : {}),
          },
          select: { reference: true },
        })

        if (input.status && input.status !== current) {
          await tx.bugStatusHistory.create({
            data: {
              bugId: id,
              changedById: user.id,
              fromStatus: current,
              toStatus: input.status,
              note: input.note ?? null,
            },
          })
        }
        return row
      })

      await refreshTesterAggregates(bug.reportedById)
      updated.push(id)
      if (input.status && input.status !== current) {
        // The same notices a single move sends: a reporter whose bug was fixed in a batch still has to re-test it.
        await notifyStatusMoved(
          { ...bug, reference },
          current,
          input.status,
          user.id,
          input.note,
          undefined,
          emailedInBatch,
        )
        onBugStatusChanged(id, current, input.status, user.id)
      }
    } catch (err) {
      // A single row failing should not abort the batch.
      skipped.push({ id, reason: err instanceof Error ? err.message : 'Unknown error' })
    }
  }

  return { updated, skipped }
}

// ─── Delete ──────────────────────────────────────────────────────────────────

export async function deleteBug(user: Express.AuthenticatedUser, id: string) {
  const resolved = await bugRelations(user, id)
  if (!resolved) throw new NotFoundError('Bug')

  const { relations, bug } = resolved
  if (!can(user, 'bug.read', relations)) throw new NotFoundError('Bug')
  authorize(user, 'bug.delete', relations)

  // A reporter may withdraw their own report only before it has been triaged.
  if (isReporterOnly(relations) && !canReporterDelete(bug.status as BugStatus)) {
    throw new ForbiddenError(
      'This report has already been triaged and cannot be withdrawn. Ask an administrator.',
    )
  }

  const [result] = await prisma.$transaction([
    prisma.bug.update({
      where: { id },
      data: { deletedAt: new Date() },
      select: { id: true, deletedAt: true },
    }),
    // "Failed — file a bug" wrote this result with the bug. Its reporter takes both back while the
    // result still waits for review; a reviewed one stays, and so does one on a bug staff delete.
    ...(isReporterOnly(relations)
      ? [
          prisma.testReport.deleteMany({
            where: {
              linkedBugId: id,
              testerId: user.id,
              result: TestCaseResult.FAIL,
              reviewStatus: ExecutionReviewStatus.PENDING,
            },
          }),
        ]
      : []),
  ])

  await refreshTesterAggregates(bug.reportedById)
  return result
}

// ─── Comments ────────────────────────────────────────────────────────────────

export async function addComment(
  user: Express.AuthenticatedUser,
  bugId: string,
  input: { body: string; isInternal: boolean },
  /** `title`: the notification's title instead of "New comment on BUG-x" (triage's information request). */
  opts: { title?: string } = {},
) {
  const resolved = await bugRelations(user, bugId)
  if (!resolved) throw new NotFoundError('Bug')

  const { relations, bug } = resolved
  if (!can(user, 'bug.read', relations)) throw new NotFoundError('Bug')
  authorize(user, 'bug.comment', relations)

  if (input.isInternal) authorize(user, 'bug.comment_internal', relations)

  const comment = await prisma.bugComment.create({
    data: { bugId, authorId: user.id, body: input.body, isInternal: input.isInternal },
    select: {
      id: true,
      body: true,
      isInternal: true,
      createdAt: true,
      author: { select: { id: true, firstName: true, lastName: true, role: true } },
    },
  })

  const detail = await prisma.bug.findUnique({
    where: { id: bugId },
    select: { reference: true },
  })
  const notice = {
    type: 'MESSAGE_RECEIVED' as const,
    title: opts.title ?? `New comment on ${detail?.reference ?? 'a bug'}`,
    link: `/app/bugs/${bugId}`,
  }

  if (input.isInternal) {
    // Internal notes tell the project's managers, the one side besides the platform that can
    // read them (owner decision, round 9 question 41). Only a manager who is still staff, as
    // `project:manager` in relations.ts: never the reporter, the customer or a tester.
    const managers = await prisma.managerAssignment.findMany({
      where: {
        projectId: bug.projectId,
        managerId: { not: user.id },
        manager: { deletedAt: null, role: { in: [Role.ADMIN, Role.SUB_ADMIN] } },
      },
      select: { managerId: true },
    })
    await createNotifications(
      managers.map((m) => m.managerId),
      notice,
    )
  } else {
    const recipients = new Set<string>()
    if (bug.reportedById !== user.id && (await reporterStillReads(bug))) {
      recipients.add(bug.reportedById)
    }

    // The customer's owners and the project's managers, as for a new bug (owner decision,
    // round 8 question 24).
    const [owners, managers] = await Promise.all([
      teamOwnerIds(bug.organisationId),
      prisma.managerAssignment.findMany({
        where: { projectId: bug.projectId, manager: STAFF_ACCOUNT },
        select: { managerId: true },
      }),
    ])
    for (const id of [...owners, ...managers.map((m) => m.managerId)]) {
      if (id !== user.id) recipients.add(id)
    }

    await createNotifications([...recipients], notice)
  }

  return comment
}

// ─── Attachments ─────────────────────────────────────────────────────────────

export async function addAttachment(
  user: Express.AuthenticatedUser,
  bugId: string,
  input: { fileId: string; caption?: string },
) {
  const resolved = await bugRelations(user, bugId)
  if (!resolved) throw new NotFoundError('Bug')

  const { relations } = resolved
  if (!can(user, 'bug.read', relations)) throw new NotFoundError('Bug')
  authorize(user, 'bug.attach', relations)

  const file = await prisma.fileObject.findFirst({
    where: { id: input.fileId, uploadedById: user.id, isComplete: true },
    select: { id: true },
  })
  if (!file) throw new BadRequestError('That file is missing or has not finished uploading')

  return prisma.bugAttachment.create({
    data: { bugId, fileId: input.fileId, caption: input.caption ?? null },
    select: {
      id: true,
      caption: true,
      file: { select: { id: true, originalName: true, mimeType: true, sizeBytes: true } },
    },
  })
}

export async function removeAttachment(
  user: Express.AuthenticatedUser,
  bugId: string,
  attachmentId: string,
) {
  const resolved = await bugRelations(user, bugId)
  if (!resolved) throw new NotFoundError('Bug')

  const { relations, bug } = resolved
  if (!can(user, 'bug.read', relations)) throw new NotFoundError('Bug')
  authorize(user, 'bug.attach', relations)

  const attachment = await prisma.bugAttachment.findFirst({
    where: { id: attachmentId, bugId },
    select: { id: true },
  })
  if (!attachment) throw new NotFoundError('Attachment')

  if (isReporterOnly(relations) && !canReporterEdit(bug.status as BugStatus)) {
    throw new ForbiddenError(
      'This report has been triaged; its attachments are now part of the record',
    )
  }

  await prisma.bugAttachment.delete({ where: { id: attachmentId } })
}
