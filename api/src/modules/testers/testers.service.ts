import { type Prisma, BugStatus, FileScope, TesterStatus, Role, UserStatus } from '@prisma/client'
import { prisma } from '../../lib/prisma.js'
import { searchTerms } from '../../lib/search.js'
import { NotFoundError, BadRequestError, ConflictError, ForbiddenError } from '../../lib/errors.js'
import { hasPermission } from '../../middleware/authorize.js'
import { PERMISSIONS } from '../../config/permissions.js'
import { buildMeta, buildOrderBy, toSkipTake } from '../../lib/pagination.js'
import {
  TESTER_SORT_FIELDS,
  DEVICE_SORT_FIELDS,
  type ListTestersQuery,
  type ListGlobalDevicesQuery,
  type ListGlobalBrowsersQuery,
  type TesterFilterQuery,
  type AssignmentCandidatesQuery,
} from './testers.schema.js'
import { createNotification } from '../notifications/notifications.service.js'
import { projectRelations } from '../../lib/access/relations.js'
import { can } from '../../lib/access/policy.js'
import {
  isLinkedInProfileUrl,
  LINKEDIN_URL_MESSAGE,
  RESUME_MAX_BYTES,
  RESUME_TYPE_MESSAGE,
  resumeTypeFor,
} from '../../lib/tester-signup.js'

/**
 * A bug that "counts" for the tester who reported it.
 *
 * Exported because the per-project work history reuses it: two definitions of
 * "accepted" that could drift would put a different number on the profile
 * header than on the project row underneath it.
 */
export const ACCEPTED_BUG_STATUSES: BugStatus[] = [
  BugStatus.CONFIRMED,
  BugStatus.FIXED,
  BugStatus.VERIFIED,
]

const profileSelect = {
  id: true,
  status: true,
  headline: true,
  bio: true,
  experienceYears: true,
  city: true,
  countryCode: true,
  ratingAverage: true,
  ratingCount: true,
  bugsReportedCount: true,
  bugsAcceptedCount: true,
  projectsCompletedCount: true,
  gender: true,
  ageGroup: true,
  lookingFor: true,
  skype: true,
  linkedinUrl: true,
  profession: true,
  verifiedAt: true,
  ndaAcceptedAt: true,
  ndaFileId: true,
  ndaFile: { select: { id: true, originalName: true, mimeType: true, sizeBytes: true } },
  resumeFile: { select: { id: true, originalName: true, mimeType: true, sizeBytes: true } },
  createdAt: true,
  user: {
    select: {
      id: true,
      email: true,
      firstName: true,
      lastName: true,
      status: true,
      avatarFileId: true,
      phone: true,
      timezone: true,
      role: true,
      emailVerifiedAt: true,
      lastLoginAt: true,
      createdAt: true,
    },
  },
  devices: true,
  /*
    A tester's browsers, beside their devices.

    `profileSelect` returned devices alone, so the admin tester page could
    show a phone but never a browser — and the Browsers list links a tester's
    name straight to that page, which then had nothing browser-shaped on it.
    The desktop half of a tester's kit was simply unreachable admin-side,
    though the discoverable-tester select has carried it all along.
  */
  browsers: {
    select: {
      id: true,
      browser: { select: { id: true, name: true } },
      browserVersion: { select: { id: true, version: true } },
      operatingSystem: { select: { id: true, name: true } },
      osVersionRef: {
        select: { id: true, version: true, operatingSystem: { select: { id: true, name: true } } },
      },
    },
  },
  skills: {
    select: {
      skill: {
        select: {
          id: true,
          name: true,
          slug: true,
          category: { select: { id: true, name: true, slug: true } },
        },
      },
    },
  },
  languages: { select: { code: true, proficiency: true } },
  workHistory: { orderBy: { startDate: 'desc' } },
} satisfies Prisma.TesterProfileSelect

/** §2.2 Crowd Tester Management — the admin-facing pool list. */
/**
 * The `where` behind every tester search — the admin tester list and the
 * assignment-candidate picker both build on it.
 *
 * Extracted rather than copied: the picker needs the same country/skill/
 * rating/device vocabulary the list already had, and two divergent copies of
 * "how do you search a tester" is how the two ended up disagreeing about
 * whether `profession` was searchable in the first place.
 */
export function testerFilterWhere(query: TesterFilterQuery): Prisma.TesterProfileWhereInput {
  return {
    // Archived testers (and testers whose underlying account was deleted
    // outright — deleteUser() sets both together) are hidden by default,
    // same as an archived Organisation — but, unlike Organisation (which has
    // no way back), explicitly asking for ARCHIVED here still finds them.
    //
    // Only accounts that are still testers. Changing someone's role away from
    // TESTER keeps their profile (changing it back reuses it), so without this
    // a customer who first signed up as a tester stayed in the pool, the
    // assignment picker and the message composer.
    ...(query.status === TesterStatus.ARCHIVED
      ? { user: { role: Role.TESTER } }
      : { user: { deletedAt: null, role: Role.TESTER }, deletedAt: null }),
    ...(query.status ? { status: query.status } : {}),
    ...(query.countryCode ? { countryCode: query.countryCode } : {}),
    ...(query.city ? { city: { contains: query.city, mode: 'insensitive' } } : {}),
    ...(query.minRating !== undefined ? { ratingAverage: { gte: query.minRating } } : {}),
    ...(query.deviceType ? { devices: { some: { type: query.deviceType } } } : {}),
    ...(query.languages?.length ? { languages: { some: { code: { in: query.languages } } } } : {}),
    /**
     * An OS a tester can actually test on. Checked against BOTH sides,
     * because the two are recorded independently: a phone is a `TesterDevice`
     * carrying its own `osName`, while a desktop browser carries its OS
     * through the browser row. Matching only devices would hide every
     * desktop-only tester from an OS filter.
     */
    ...(query.osName
      ? {
          OR: [
            { devices: { some: { osName: { contains: query.osName, mode: 'insensitive' } } } },
            {
              browsers: {
                some: {
                  OR: [
                    {
                      operatingSystem: {
                        name: { contains: query.osName, mode: 'insensitive' },
                      },
                    },
                    {
                      osVersionRef: {
                        operatingSystem: { name: { contains: query.osName, mode: 'insensitive' } },
                      },
                    },
                  ],
                },
              },
            },
          ],
        }
      : {}),
    ...(query.browser
      ? {
          browsers: {
            some: { browser: { name: { contains: query.browser, mode: 'insensitive' } } },
          },
        }
      : {}),
    /**
     * Skills and search share one AND, because an object cannot carry the key
     * twice — the second would silently replace the first and drop whichever
     * filter lost.
     *
     * One clause per skill, since every requested skill must be present. One
     * clause per search TERM, since every term must match some column: that
     * is what lets "devi madduri" find a person whose name is split across
     * two columns, in either order.
     *
     * `profession` is in the OR because the discoverable-tester search has
     * always had it and this one never did — the same box answering two
     * different questions depending on which page you typed it into.
     */
    ...(() => {
      const and: Prisma.TesterProfileWhereInput[] = [
        ...(query.skills ?? []).map((slug) => ({ skills: { some: { skill: { slug } } } })),
        ...searchTerms(query.search).map((term) => ({
          OR: [
            { user: { email: { contains: term, mode: 'insensitive' as const } } },
            { user: { firstName: { contains: term, mode: 'insensitive' as const } } },
            { user: { lastName: { contains: term, mode: 'insensitive' as const } } },
            { headline: { contains: term, mode: 'insensitive' as const } },
            { profession: { contains: term, mode: 'insensitive' as const } },
          ],
        })),
      ]
      return and.length > 0 ? { AND: and } : {}
    })(),
  }
}

/**
 * What a tester looks like when you are deciding whether to put them on a
 * build — and nothing more.
 *
 * Deliberately NOT `profileSelect`. That one carries bio, gender, age group,
 * Skype, LinkedIn, phone, timezone, NDA metadata and the tester's entire work
 * history, which is right for one admin looking at one tester and wrong for a
 * hundred rows in a picker: it is a large payload, most of it is personal
 * detail nobody is reading at that moment, and none of it helps answer "can
 * this person test this build".
 *
 * Browsers are here and absent from `profileSelect`, which is why the invite
 * list could never show what a tester actually runs.
 */
const candidateSelect = {
  id: true,
  status: true,
  /** The picker holds back a tester who has not accepted it: inviting them is refused. */
  ndaAcceptedAt: true,
  headline: true,
  profession: true,
  city: true,
  countryCode: true,
  experienceYears: true,
  ratingAverage: true,
  ratingCount: true,
  bugsAcceptedCount: true,
  projectsCompletedCount: true,
  user: {
    select: { id: true, email: true, firstName: true, lastName: true, avatarFileId: true },
  },
  skills: { select: { skill: { select: { id: true, name: true, slug: true } } }, take: 12 },
  languages: { select: { code: true, proficiency: true }, take: 8 },
  devices: {
    select: {
      id: true,
      type: true,
      manufacturer: true,
      model: true,
      osName: true,
      osVersion: true,
    },
    take: 12,
  },
  browsers: {
    select: {
      id: true,
      browser: { select: { id: true, name: true } },
      browserVersion: { select: { id: true, version: true } },
      operatingSystem: { select: { id: true, name: true } },
      osVersionRef: {
        select: { id: true, version: true, operatingSystem: { select: { id: true, name: true } } },
      },
    },
    take: 12,
  },
} satisfies Prisma.TesterProfileSelect

/** The composer's recipient rows: a candidate without the email address. */
const recipientSelect = {
  ...candidateSelect,
  user: { select: { id: true, firstName: true, lastName: true, avatarFileId: true } },
} satisfies Prisma.TesterProfileSelect

/**
 * Testers who could be put on a build, with their standing on it.
 *
 * The assignment picker's one read. `assignment` is the whole reason this is
 * project-aware rather than a plain tester search: the caller has to be able
 * to show "already on this build" without loading the roster separately and
 * cross-referencing in the browser, which breaks the moment the list is
 * paginated.
 *
 * Null `assignment` means never invited to THIS build. A tester on a
 * different build of the same project is a legitimate candidate here — see
 * the schema comment on `ProjectAssignment.buildId`.
 */
export async function listAssignmentCandidates(
  user: Express.AuthenticatedUser,
  buildId: string,
  query: AssignmentCandidatesQuery,
) {
  /**
   * Resolved first, so a build that does not exist (or was deleted while the
   * picker was open) is a 404 rather than an empty result set. An empty list
   * would read as "nobody matches", which is a different and misleading
   * answer.
   */
  const build = await prisma.build.findFirst({
    where: { id: buildId, deletedAt: null },
    select: { id: true, projectId: true },
  })
  if (!build) throw new NotFoundError('Build')
  // The roster is the project's: the picker answers only someone who may
  // assign testers to it, the same rule as POST /projects/:id/assignments.
  // A Sub-Admin held to their assigned projects gets a 404 on any other.
  const access = await projectRelations(user, build.projectId)
  if (!access || !can(user, 'project.assign_testers', access.relations)) {
    throw new NotFoundError('Build')
  }

  const where = testerFilterWhere(query)

  const [items, total] = await Promise.all([
    prisma.testerProfile.findMany({
      where,
      select: {
        ...candidateSelect,
        /**
         * Hung off `user`, not the profile: `ProjectAssignment.testerId` is a
         * `User.id` (see the schema), so the roster relation lives there.
         */
        user: {
          select: {
            ...candidateSelect.user.select,
            assignments: {
              where: { buildId },
              select: { id: true, status: true, invitedAt: true, respondedAt: true },
              take: 1,
            },
          },
        },
      },
      orderBy: testerOrderBy(query.sort, query.order, 'ratingAverage'),
      ...toSkipTake(query),
    }),
    prisma.testerProfile.count({ where }),
  ])

  return {
    items: items.map((tester) => {
      const { assignments, ...user } = tester.user
      return { ...tester, user, assignment: assignments[0] ?? null }
    }),
    meta: buildMeta(query, total),
  }
}

/**
 * Testers who could receive a message, and nothing else about them.
 *
 * The composer's recipient picker. Same filters as every other tester
 * search — the useful question there is "everyone in Egypt who tests on
 * Android", exactly as it is on the assignment picker — but deliberately on
 * `candidateSelect` rather than `profileSelect`.
 *
 * That choice is the point of the endpoint existing at all. The composer used
 * to page through `GET /testers`, which answers with `profileSelect`: bio,
 * gender, age group, phone number, Skype and LinkedIn handles, timezone, NDA
 * metadata and the tester's whole work history — for every row, on a screen
 * whose only question is "who gets this message". None of it was displayed;
 * all of it crossed the wire and sat in the page payload. Choosing a
 * recipient does not require reading their private life.
 *
 * No `assignment` field here, unlike the assignment candidates: a broadcast
 * is not build-scoped, so there is no roster to report anyone against.
 *
 * No email either (owner decision, round 9): `communication.write` does not
 * include `tester.read`, a name is enough to pick someone, and the message
 * goes to their account, not to an address.
 */
export async function listMessageRecipients(query: ListTestersQuery) {
  const where = testerFilterWhere(query)

  const [items, total] = await Promise.all([
    prisma.testerProfile.findMany({
      where,
      select: recipientSelect,
      orderBy: testerOrderBy(query.sort, query.order, 'ratingAverage'),
      ...toSkipTake(query),
    }),
    prisma.testerProfile.count({ where }),
  ])

  return { items, meta: buildMeta(query, total) }
}

/** Unrated testers (null average) sort last either way; Postgres puts NULL first on DESC. */
function testerOrderBy(
  sort: string | undefined,
  order: 'asc' | 'desc',
  fallback: (typeof TESTER_SORT_FIELDS)[number],
): Prisma.TesterProfileOrderByWithRelationInput[] {
  const orderBy = buildOrderBy(sort, order, TESTER_SORT_FIELDS, fallback)
  // The id breaks ties (all the unrated testers), so paging never repeats or skips a tester.
  return [
    orderBy.ratingAverage ? { ratingAverage: { sort: order, nulls: 'last' } } : orderBy,
    { id: 'asc' },
  ]
}

export async function listTesters(query: ListTestersQuery) {
  const where = testerFilterWhere(query)

  const [items, total] = await Promise.all([
    prisma.testerProfile.findMany({
      where,
      select: profileSelect,
      orderBy: testerOrderBy(query.sort, query.order, 'createdAt'),
      ...toSkipTake(query),
    }),
    prisma.testerProfile.count({ where }),
  ])

  return { items, meta: buildMeta(query, total) }
}

const globalDeviceSelect = {
  id: true,
  type: true,
  manufacturer: true,
  model: true,
  osName: true,
  osVersion: true,
  screenSize: true,
  ramGb: true,
  network: true,
  browser: true,
  isPrimary: true,
  createdAt: true,
  testerProfile: {
    select: {
      id: true,
      countryCode: true,
      user: { select: { id: true, firstName: true, lastName: true } },
    },
  },
} satisfies Prisma.TesterDeviceSelect

/**
 * §18 "Global Assets Management" — every device (and, filtered, every
 * recorded browser) across every tester, browsable by an admin. See the
 * schema-level note on `listGlobalDevicesQuery` for why this reads from
 * `TesterDevice` rather than a separate catalogue table.
 */
export async function listGlobalDevices(query: ListGlobalDevicesQuery) {
  const where: Prisma.TesterDeviceWhereInput = {
    // Both conditions target the same relation, so they're merged into one
    // `testerProfile` filter rather than spread as separate top-level keys —
    // two `...(cond ? {testerProfile: ...} : {})` spreads would silently
    // overwrite each other instead of combining.
    testerProfile: {
      // Still a tester: a profile outlives a role change, as in `testerFilterWhere`.
      user: { deletedAt: null, role: Role.TESTER },
      ...(query.countryCode ? { countryCode: query.countryCode } : {}),
    },
    ...(query.type ? { type: query.type } : {}),
    ...(query.onlyWithBrowser ? { browser: { not: null } } : {}),
    ...(query.search
      ? {
          OR: [
            { model: { contains: query.search, mode: 'insensitive' } },
            { manufacturer: { contains: query.search, mode: 'insensitive' } },
            { browser: { contains: query.search, mode: 'insensitive' } },
            { osName: { contains: query.search, mode: 'insensitive' } },
          ],
        }
      : {}),
  }

  const [items, total] = await Promise.all([
    prisma.testerDevice.findMany({
      where,
      select: globalDeviceSelect,
      orderBy: buildOrderBy(query.sort, query.order, DEVICE_SORT_FIELDS, 'createdAt'),
      ...toSkipTake(query),
    }),
    prisma.testerDevice.count({ where }),
  ])

  return { items, meta: buildMeta(query, total) }
}

/**
 * §18 Global Assets — every browser any tester has registered.
 *
 * ── WHY THIS EXISTS SEPARATELY FROM `listGlobalDevices`
 *
 * A browser is its own record. The admin Browsers page used to call the
 * devices endpoint with `onlyWithBrowser`, which filters on
 * `TesterDevice.browser` — a column nothing has ever written, so the page was
 * empty on a platform holding 5,469 `TesterBrowser` rows.
 *
 * The OS is read from `osVersionRef` first and the family second: a version
 * implies exactly one OS, so the ref is the source of truth whenever both are
 * set (the same order the schema comment on `osVersionRefId` describes).
 */
const globalBrowserSelect = {
  id: true,
  createdAt: true,
  browser: { select: { name: true } },
  browserVersion: { select: { version: true } },
  operatingSystem: { select: { name: true } },
  osVersionRef: { select: { version: true, operatingSystem: { select: { name: true } } } },
  testerProfile: {
    select: {
      id: true,
      countryCode: true,
      user: { select: { id: true, firstName: true, lastName: true } },
    },
  },
} satisfies Prisma.TesterBrowserSelect

/** A version without its OS family repeated in front of it. */
function stripFamily(version: string | null, family: string | null): string | null {
  if (!version || !family) return version
  if (!version.toLowerCase().startsWith(family.toLowerCase())) return version
  const rest = version.slice(family.length).trim()
  return rest.length > 0 ? rest : version
}

export async function listGlobalBrowsers(query: ListGlobalBrowsersQuery) {
  const where: Prisma.TesterBrowserWhereInput = {
    testerProfile: {
      user: { deletedAt: null, role: Role.TESTER },
      ...(query.countryCode ? { countryCode: query.countryCode } : {}),
    },
    ...(query.search
      ? {
          OR: [
            { browser: { name: { contains: query.search, mode: 'insensitive' } } },
            { browserVersion: { version: { contains: query.search, mode: 'insensitive' } } },
            { operatingSystem: { name: { contains: query.search, mode: 'insensitive' } } },
            { osVersionRef: { version: { contains: query.search, mode: 'insensitive' } } },
          ],
        }
      : {}),
  }

  const [rows, total] = await Promise.all([
    prisma.testerBrowser.findMany({
      where,
      select: globalBrowserSelect,
      orderBy: { createdAt: 'desc' },
      ...toSkipTake(query),
    }),
    prisma.testerBrowser.count({ where }),
  ])

  /*
    Flattened here rather than in the page: three nested relations describing
    one browser is the API's shape, not something every caller should have to
    reassemble.
  */
  const items = rows.map((row) => {
    const osName = row.osVersionRef?.operatingSystem.name ?? row.operatingSystem?.name ?? null
    return {
      id: row.id,
      createdAt: row.createdAt,
      browser: row.browser.name,
      browserVersion: row.browserVersion?.version ?? null,
      osName,
      /*
        `OsVersion.version` carries the whole legacy string — "Windows 10",
        "Android 11.0" — so returning it beside the family would read
        "Windows · Windows 10". The family is stripped off the front, the
        same way a tester's device reports its OS.
      */
      osVersion: stripFamily(row.osVersionRef?.version ?? null, osName),
      testerProfile: row.testerProfile,
    }
  })

  return { items, meta: buildMeta(query, total) }
}

export async function getTesterById(id: string) {
  // No deletedAt restriction here, deliberately — matches getUser(): an
  // admin opening a specific tester by id should see it regardless of
  // archived state.
  const profile = await prisma.testerProfile.findUnique({ where: { id }, select: profileSelect })
  if (!profile) throw new NotFoundError('Tester')
  return profile
}

/** §2.3 — the tester's own profile. */
export async function getMyProfile(userId: string) {
  const profile = await prisma.testerProfile.findUnique({
    where: { userId },
    select: profileSelect,
  })
  if (!profile) throw new NotFoundError('Tester profile')
  return profile
}

async function requireOwnProfile(userId: string) {
  const profile = await prisma.testerProfile.findUnique({
    where: { userId },
    // `ndaAcceptedAt` is here so `setNdaDocument` can preserve an existing
    // acceptance timestamp rather than overwriting it with today's date.
    select: { id: true, status: true, ndaAcceptedAt: true, linkedinUrl: true },
  })
  if (!profile) throw new NotFoundError('Tester profile')
  return profile
}

/**
 * Free-text profile columns a tester may blank out.
 *
 * The schema lets these through as `''`; the column is nullable. Writing the
 * empty string instead of null would leave the field "set to nothing", which
 * then renders as an empty value rather than the em dash every other unset
 * field shows — so the two representations are collapsed here, once, rather
 * than at each of the half-dozen read sites.
 */
const CLEARABLE_PROFILE_FIELDS = [
  'headline',
  'bio',
  'experienceYears',
  'city',
  'countryCode',
  'gender',
  'ageGroup',
  'lookingFor',
  'skype',
  'linkedinUrl',
  'profession',
] as const

export async function updateMyProfile(userId: string, input: Record<string, unknown>) {
  const profile = await requireOwnProfile(userId)

  // Checked only when the link changes: the profile form sends every field on
  // each save, and a tester whose older link predates this rule must still be
  // able to edit the rest of their profile.
  const linkedinUrl = input.linkedinUrl
  if (
    typeof linkedinUrl === 'string' &&
    linkedinUrl !== '' &&
    linkedinUrl !== profile.linkedinUrl &&
    !isLinkedInProfileUrl(linkedinUrl)
  ) {
    throw new BadRequestError(LINKEDIN_URL_MESSAGE)
  }

  const data: Record<string, unknown> = { ...input }
  for (const field of CLEARABLE_PROFILE_FIELDS) {
    if (data[field] === '') data[field] = null
  }

  return prisma.testerProfile.update({
    where: { id: profile.id },
    data,
    select: profileSelect,
  })
}

/**
 * Attach the tester's signed NDA.
 *
 * The file must be one this tester uploaded and finished — the same rule bug
 * attachments enforce. Without that check a tester could point their profile
 * at any file id in the system and have the admin NDA panel serve it back.
 */
export async function setNdaDocument(userId: string, fileId: string) {
  const profile = await requireOwnProfile(userId)

  const file = await prisma.fileObject.findUnique({
    where: { id: fileId },
    select: { id: true, uploadedById: true, isComplete: true },
  })
  if (!file?.isComplete) throw new NotFoundError('File')
  if (file.uploadedById !== userId) {
    throw new ForbiddenError('That file belongs to someone else')
  }

  return prisma.testerProfile.update({
    where: { id: profile.id },
    // Returning the NDA document also counts as accepting it — a tester who
    // signed and returned the paper has done strictly more than clicking the
    // online acceptance, so recording only the file would leave the profile
    // reading "NDA not accepted" while holding a signed copy.
    data: { ndaFileId: fileId, ndaAcceptedAt: profile.ndaAcceptedAt ?? new Date() },
    select: profileSelect,
  })
}

/**
 * Attach the tester's resume, uploaded through the tester upload route.
 *
 * Their own finished upload only (same rule as the NDA), filed as a private
 * TESTER_DOCUMENT so only they and staff who read testers can download it,
 * and of the same types and size sign-up accepts.
 */
export async function setResume(userId: string, fileId: string) {
  const profile = await requireOwnProfile(userId)

  const file = await prisma.fileObject.findUnique({
    where: { id: fileId },
    select: {
      uploadedById: true,
      isComplete: true,
      scope: true,
      originalName: true,
      mimeType: true,
      sizeBytes: true,
    },
  })
  if (!file?.isComplete) throw new NotFoundError('File')
  if (file.uploadedById !== userId) {
    throw new ForbiddenError('That file belongs to someone else')
  }
  if (
    file.scope !== FileScope.TESTER_DOCUMENT ||
    resumeTypeFor(file.originalName) !== file.mimeType ||
    file.sizeBytes > RESUME_MAX_BYTES
  ) {
    throw new BadRequestError(RESUME_TYPE_MESSAGE)
  }

  return prisma.testerProfile.update({
    where: { id: profile.id },
    data: { resumeFileId: fileId },
    select: profileSelect,
  })
}

/**
 * §2.2 — Admin moves a tester through the onboarding pipeline.
 * Suspending a tester also suspends the underlying user account, so their
 * session is cut off at the next request (see authenticate middleware).
 */
export async function changeTesterStatus(
  actor: Express.AuthenticatedUser,
  testerProfileId: string,
  status: TesterStatus,
  reason?: string,
) {
  const actorId = actor.id
  const profile = await prisma.testerProfile.findUnique({
    where: { id: testerProfileId },
    select: {
      id: true,
      status: true,
      userId: true,
      user: { select: { status: true, role: true } },
    },
  })
  if (!profile) throw new NotFoundError('Tester')
  // A profile outlives a role change, and the roster still links to it.
  // Suspending here suspends the account, so a customer who once tested was
  // suspended and signed out from a page about a tester they no longer are.
  if (profile.user.role !== Role.TESTER) {
    throw new ConflictError('This person is no longer a tester. Their account is managed in Users.')
  }
  // Bringing the profile back alone would leave a live tester on an account
  // that cannot sign in. A profile archived the old way, on its own, sits on
  // a live account with nothing to reinstate in Users, so it may move here.
  if (profile.user.status === UserStatus.ARCHIVED) {
    throw new ConflictError('This account is archived. Reinstate it from Users first.')
  }
  /*
    Suspending and reinstating are `tester.suspend`; every other move
    (verifying, sending back to pending) is `tester.verify`. The route lets
    either through, so the move itself decides which one it needs.
  */
  const suspendMove =
    status === TesterStatus.SUSPENDED ||
    profile.status === TesterStatus.SUSPENDED ||
    profile.user.status === UserStatus.SUSPENDED
  const needed = suspendMove ? PERMISSIONS.TESTER_SUSPEND : PERMISSIONS.TESTER_VERIFY
  if (!hasPermission(actor, needed)) {
    throw new ForbiddenError(
      suspendMove
        ? 'Suspending or reinstating a tester needs the tester.suspend permission'
        : 'Verifying a tester needs the tester.verify permission',
    )
  }

  const updated = await prisma.$transaction(async (tx) => {
    const result = await tx.testerProfile.update({
      where: { id: testerProfileId },
      data: {
        status,
        verifiedAt: status === TesterStatus.ACTIVE ? new Date() : null,
        verifiedById: status === TesterStatus.ACTIVE ? actorId : null,
      },
      select: profileSelect,
    })

    if (status === TesterStatus.SUSPENDED) {
      await tx.user.update({
        where: { id: profile.userId },
        data: { status: UserStatus.SUSPENDED },
      })
      // Ends every session, as suspending on the Users page does
      // (`changeStatus`). Left live, the open tab showed an error page rather
      // than sign-in, and reinstating the tester brought every old session,
      // a stolen one included, back to life without a sign-in.
      await tx.session.updateMany({
        where: { userId: profile.userId, revokedAt: null },
        data: { revokedAt: new Date(), revokedReason: 'account_suspended' },
      })
    } else {
      // Reinstating: return the account to ACTIVE only if it was suspended.
      // Checked on the account, not the profile, so an account suspended on
      // the Users page before the two were kept in step comes back too.
      await tx.user.updateMany({
        where: { id: profile.userId, status: UserStatus.SUSPENDED },
        data: { status: UserStatus.ACTIVE },
      })
      // Verifying a tester whose email is not confirmed also activates the
      // PENDING account, as "Activate now" on Users does (owner decision,
      // round 9 question 17). Left PENDING, the Testers page said Active and
      // every invitation failed with "account is not active". The email stays
      // unconfirmed: nobody confirmed it.
      if (status === TesterStatus.ACTIVE) {
        await tx.user.updateMany({
          where: { id: profile.userId, status: UserStatus.PENDING },
          data: { status: UserStatus.ACTIVE },
        })
      }
    }

    return result
  })

  await createNotification({
    userId: profile.userId,
    type: 'TESTER_STATUS_CHANGED',
    title: `Your tester status is now ${status.toLowerCase().replace('_', ' ')}`,
    body: reason ?? undefined,
    link: '/app/tester/profile',
  })

  return updated
}

/**
 * Confirming their email address is what makes a tester ACTIVE — called
 * from `authService.verifyEmail()`, not from an admin route, so there is no
 * human `actorId` to record: `verifiedById` stays null, distinguishing
 * "verified by confirming their email" from `changeTesterStatus`'s admin
 * review.
 *
 * Deliberately narrow: only ever moves a profile OUT of PENDING. A tester an
 * admin has already SUSPENDED (or ARCHIVED, via the underlying account)
 * stays exactly there — re-confirming an email (or a token used twice) must
 * never undo a real decision someone already made. No-op, not an error, for
 * a user who is not a tester at all, or whose profile is already past
 * PENDING.
 */
export async function verifyTesterOnEmailConfirmed(userId: string): Promise<void> {
  const profile = await prisma.testerProfile.findUnique({
    where: { userId },
    select: { id: true, status: true },
  })
  if (!profile) return
  if (profile.status !== TesterStatus.PENDING) return

  // Conditional, so two confirmations landing together (a double press, or
  // two links from a resend) activate once and notify once.
  const moved = await prisma.testerProfile.updateMany({
    where: { id: profile.id, status: TesterStatus.PENDING },
    data: { status: TesterStatus.ACTIVE, verifiedAt: new Date(), verifiedById: null },
  })
  if (moved.count === 0) return

  await createNotification({
    userId,
    type: 'TESTER_STATUS_CHANGED',
    title: 'Your tester status is now active',
    link: '/app/tester/profile',
  })
}

// ─── Devices ─────────────────────────────────────────────────────────────────

/**
 * Catalog fields a device may be submitted with, mapped to the free-text
 * columns they mirror into on create. A catalog pick fills the matching
 * free-text field ONLY when the caller left it blank — an explicit typed
 * value always wins, since it describes this tester's actual unit more
 * precisely than the catalog default (e.g. a modified/unusual OS string).
 */
async function resolveDeviceCatalogMirror(
  input: Prisma.TesterDeviceUncheckedCreateInput,
): Promise<Partial<Prisma.TesterDeviceUncheckedCreateInput>> {
  const mirror: Partial<Prisma.TesterDeviceUncheckedCreateInput> = {}

  if (input.deviceModelId && !input.manufacturer) {
    const model = await prisma.deviceModel.findUnique({
      where: { id: input.deviceModelId },
      select: { brand: { select: { name: true } } },
    })
    // `model` (the free-text model name) is always caller-supplied — the
    // brief treats the exact model name as tester input even when the brand
    // is picked from the catalog, since model names vary more than the
    // catalog can keep pace with. Only the brand mirrors here.
    if (model) mirror.manufacturer = model.brand.name
  }
  // Each field is filled on its own: the form sends a typed OS name beside the
  // picked version, and requiring both blank dropped the picked version.
  if (input.osVersionRefId && (!input.osName || !input.osVersion)) {
    const version = await prisma.osVersion.findUnique({
      where: { id: input.osVersionRefId },
      select: { version: true, operatingSystem: { select: { name: true } } },
    })
    if (version) {
      if (!input.osName) mirror.osName = version.operatingSystem.name
      if (!input.osVersion) mirror.osVersion = version.version
    }
  }
  if (input.primaryNetworkId && !input.network) {
    const network = await prisma.networkProvider.findUnique({
      where: { id: input.primaryNetworkId },
      select: { name: true },
    })
    if (network) mirror.network = network.name
  }

  return mirror
}

export async function addDevice(
  userId: string,
  input: Omit<Prisma.TesterDeviceUncheckedCreateInput, 'id' | 'testerProfileId' | 'createdAt'>,
) {
  const profile = await requireOwnProfile(userId)
  const mirror = await resolveDeviceCatalogMirror(input as Prisma.TesterDeviceUncheckedCreateInput)

  return prisma.$transaction(async (tx) => {
    // Only one device can be primary, so clear the flag before setting a new one.
    if (input.isPrimary === true) {
      await tx.testerDevice.updateMany({
        where: { testerProfileId: profile.id },
        data: { isPrimary: false },
      })
    }
    return tx.testerDevice.create({
      data: { ...input, ...mirror, testerProfileId: profile.id },
    })
  })
}

/**
 * Correct an existing device.
 *
 * Previously the only way to fix a typo was delete-and-re-add, which throws
 * away `createdAt` and reads as destructive for what is really an edit.
 *
 * The catalog mirror runs again on the submitted values, matching `addDevice`
 * — a caller who switches the brand pick and clears the free-text field gets
 * the new brand mirrored in, and one who typed their own value keeps it.
 */
/**
 * The device's optional text, blank. An edit sends the whole device (the same
 * schema as adding one) and leaves out a box the tester emptied, so anything
 * not sent is cleared. Spreading the input over this used to keep the old
 * value instead: a tester who emptied "RAM" saw "Device saved" and the old RAM.
 * The catalog ids are not here: the edit form does not carry them.
 */
const CLEARED_DEVICE_TEXT = {
  manufacturer: null,
  osName: null,
  osVersion: null,
  screenSize: null,
  ramGb: null,
  storageGb: null,
  network: null,
  browser: null,
} satisfies Prisma.TesterDeviceUncheckedUpdateInput

export async function updateDevice(
  userId: string,
  deviceId: string,
  input: Omit<Prisma.TesterDeviceUncheckedCreateInput, 'id' | 'testerProfileId' | 'createdAt'>,
) {
  const profile = await requireOwnProfile(userId)
  const device = await prisma.testerDevice.findUnique({
    where: { id: deviceId },
    select: { testerProfileId: true },
  })
  if (!device) throw new NotFoundError('Device')
  if (device.testerProfileId !== profile.id) {
    throw new ForbiddenError('That device belongs to another tester')
  }

  const mirror = await resolveDeviceCatalogMirror(input as Prisma.TesterDeviceUncheckedCreateInput)

  return prisma.$transaction(async (tx) => {
    // Only one device can be primary, so clear the flag elsewhere before
    // setting it here — same rule the create path enforces.
    if (input.isPrimary === true) {
      await tx.testerDevice.updateMany({
        where: { testerProfileId: profile.id, id: { not: deviceId } },
        data: { isPrimary: false },
      })
    }
    return tx.testerDevice.update({
      where: { id: deviceId },
      data: { ...CLEARED_DEVICE_TEXT, ...input, ...mirror },
    })
  })
}

export async function removeDevice(userId: string, deviceId: string) {
  const profile = await requireOwnProfile(userId)
  const device = await prisma.testerDevice.findUnique({
    where: { id: deviceId },
    select: { testerProfileId: true },
  })
  if (!device) throw new NotFoundError('Device')
  if (device.testerProfileId !== profile.id) {
    throw new ForbiddenError('That device belongs to another tester')
  }
  await prisma.testerDevice.delete({ where: { id: deviceId } })
}

// ─── Work history ─────────────────────────────────────────────────────────────

export async function addWorkHistory(
  userId: string,
  input: Omit<Prisma.TesterWorkHistoryUncheckedCreateInput, 'id' | 'testerProfileId' | 'createdAt'>,
) {
  const profile = await requireOwnProfile(userId)
  return prisma.testerWorkHistory.create({
    data: { ...input, testerProfileId: profile.id },
  })
}

export async function removeWorkHistory(userId: string, workHistoryId: string) {
  const profile = await requireOwnProfile(userId)
  const entry = await prisma.testerWorkHistory.findUnique({
    where: { id: workHistoryId },
    select: { testerProfileId: true },
  })
  if (!entry) throw new NotFoundError('Work history entry')
  if (entry.testerProfileId !== profile.id) {
    throw new ForbiddenError('That work history entry belongs to another tester')
  }
  await prisma.testerWorkHistory.delete({ where: { id: workHistoryId } })
}

// ─── Skills & languages ──────────────────────────────────────────────────────

/**
 * Replaces the tester's skill set with a selection from the catalog — no
 * longer free text (§13 "do not allow arbitrary duplicate skill names when a
 * catalog entry already exists"; catalog creation now lives in
 * `catalog.routes.ts`). Ids that don't resolve to an active catalog skill are
 * silently dropped rather than rejecting the whole save: the catalog is
 * fetched separately from this write, so a skill retired between the two
 * requests should not block saving the rest of a valid selection.
 *
 * ── Why the transaction is kept deliberately small
 *
 * Only the delete-then-recreate of THIS tester's rows needs atomicity — a
 * tester must never be observable with a half-replaced skill set. The final
 * profile read does not belong inside it: it only builds the response
 * payload, and reading it after the commit is if anything more correct, since
 * it is then guaranteed to reflect committed state. `profileSelect` fans out
 * across five relations and each Prisma round trip to a remote Postgres is
 * ~1s against a 5s interactive-transaction budget, so keeping the read out
 * matters for the same reason it did when this accepted free text.
 */
export async function setSkills(userId: string, skillIds: string[]) {
  const profile = await requireOwnProfile(userId)
  const requested = [...new Set(skillIds)]

  const valid = await prisma.skill.findMany({
    where: { id: { in: requested }, isActive: true },
    select: { id: true },
  })

  await prisma.$transaction(async (tx) => {
    await tx.testerSkill.deleteMany({ where: { testerProfileId: profile.id } })
    if (valid.length > 0) {
      await tx.testerSkill.createMany({
        data: valid.map((s) => ({ testerProfileId: profile.id, skillId: s.id })),
      })
    }
  })

  return prisma.testerProfile.findUnique({ where: { id: profile.id }, select: profileSelect })
}

/** Replaces the tester's language set. Same transaction-scoping rationale as `setSkills`. */
export async function setLanguages(
  userId: string,
  languages: { code: string; proficiency: string }[],
) {
  const profile = await requireOwnProfile(userId)

  await prisma.$transaction(async (tx) => {
    await tx.testerLanguage.deleteMany({ where: { testerProfileId: profile.id } })
    if (languages.length > 0) {
      await tx.testerLanguage.createMany({
        data: languages.map((l) => ({ ...l, testerProfileId: profile.id })),
      })
    }
  })

  return prisma.testerProfile.findUnique({ where: { id: profile.id }, select: profileSelect })
}

export async function acceptNda(userId: string) {
  const profile = await requireOwnProfile(userId)
  return prisma.testerProfile.update({
    where: { id: profile.id },
    data: { ndaAcceptedAt: new Date() },
    select: { id: true, ndaAcceptedAt: true },
  })
}

/**
 * Recomputes the denormalised counters on a tester profile. Called after bug
 * and rating writes rather than on read, because the admin pool list sorts on
 * these columns.
 */
export async function refreshTesterAggregates(userId: string): Promise<void> {
  const profile = await prisma.testerProfile.findUnique({
    where: { userId },
    select: { id: true },
  })
  if (!profile) return

  const [bugStats, acceptedCount, ratingStats, completedCount] = await Promise.all([
    prisma.bug.count({ where: { reportedById: userId, deletedAt: null } }),
    prisma.bug.count({
      where: {
        reportedById: userId,
        deletedAt: null,
        status: { in: ACCEPTED_BUG_STATUSES },
      },
    }),
    prisma.rating.aggregate({
      where: { subjectUserId: userId, subjectType: 'TESTER', isVisible: true },
      _avg: { score: true },
      _count: { score: true },
    }),
    // Distinct PROJECTS, not roster rows — a tester who completed 2 builds
    // of the same project has still completed 1 project, which is what this
    // publicly-displayed figure claims to mean.
    prisma.projectAssignment
      .findMany({
        where: { testerId: userId, status: 'COMPLETED' },
        select: { projectId: true },
        distinct: ['projectId'],
      })
      .then((rows) => rows.length),
  ])

  await prisma.testerProfile.update({
    where: { id: profile.id },
    data: {
      bugsReportedCount: bugStats,
      bugsAcceptedCount: acceptedCount,
      ratingAverage: ratingStats._avg.score ?? null,
      ratingCount: ratingStats._count.score,
      projectsCompletedCount: completedCount,
    },
  })
}

/**
 * Guard used before assigning a tester to a project (§2.2 Project Management).
 * Only a verified tester who has accepted the NDA may be assigned work.
 */
export async function assertAssignable(
  testerUserId: string,
  db: Prisma.TransactionClient = prisma,
): Promise<void> {
  const profile = await db.testerProfile.findUnique({
    where: { userId: testerUserId },
    select: {
      status: true,
      ndaAcceptedAt: true,
      user: { select: { role: true, status: true, firstName: true, lastName: true, email: true } },
    },
  })

  if (!profile) throw new BadRequestError('That user is not a tester')
  if (profile.user.role !== Role.TESTER) throw new BadRequestError('That user is not a tester')
  /*
    Named, because one refusal fails the whole batch: "a tester has not
    accepted the NDA" in a batch of twenty leaves the admin guessing whom to
    take out.
  */
  const who =
    [profile.user.firstName, profile.user.lastName].filter(Boolean).join(' ').trim() ||
    profile.user.email
  if (profile.status !== TesterStatus.ACTIVE) {
    throw new BadRequestError(`${who} is not a verified tester, so cannot be assigned to a project`)
  }
  if (profile.user.status !== UserStatus.ACTIVE) {
    throw new BadRequestError(`${who}'s account is not active`)
  }
  if (!profile.ndaAcceptedAt) {
    throw new BadRequestError(`${who} has not accepted the NDA yet`)
  }
}

/**
 * The same rule, asked by the tester about themselves when they accept an
 * invitation: accepting puts them to work just as being assigned does. An
 * invitation outlives the profile it was sent to, so a tester sent back to
 * pending, or one invited before the NDA was required, could otherwise accept
 * and start filing bugs. Worded for the tester, with the step left to do.
 */
export async function assertMayTakeWork(testerUserId: string): Promise<void> {
  const profile = await prisma.testerProfile.findUnique({
    where: { userId: testerUserId },
    select: { status: true, ndaAcceptedAt: true },
  })
  if (profile?.status === TesterStatus.PENDING) {
    throw new ForbiddenError(
      'Your tester profile is not verified yet. Verify your email address, then accept the invitation.',
    )
  }
  if (profile?.status !== TesterStatus.ACTIVE) {
    throw new ForbiddenError('Your tester account is not active, so you cannot accept work now.')
  }
  if (!profile.ndaAcceptedAt) {
    throw new ForbiddenError('Accept the NDA on your profile, then accept the invitation.')
  }
}

/**
 * Filing work (a bug, a test result) needs an ACTIVE tester profile, not only
 * a live roster row: the row outlives the profile it was given to, so a tester
 * an admin sent back to PENDING still holds it (owner decision, round 9
 * question 18). One check, so filing a bug and filing a test result agree.
 */
export async function assertProfileMayFile(testerUserId: string, what: string): Promise<void> {
  if (!(await profileMayFile(testerUserId))) {
    throw new ForbiddenError(`Your tester profile is not active, so you cannot report ${what}.`)
  }
}

/** The same answer, for a page deciding whether to offer the form. */
export async function profileMayFile(testerUserId: string): Promise<boolean> {
  const profile = await prisma.testerProfile.findUnique({
    where: { userId: testerUserId },
    select: { status: true },
  })
  return profile?.status === TesterStatus.ACTIVE
}

// ─── Crowdtester discovery, for the customer side (§44) ──────────────────────

/**
 * What a customer may see of the crowd.
 *
 * ── WHY THIS IS NOT `listTesters`
 *
 * That one is admin tooling: it selects the user's email, the rejection
 * reason, the full work history, and it is gated on the `tester.read`
 * permission a customer does not hold. Reusing it with a different guard would
 * hand a client the pool's contact details. This is a deliberately narrower
 * projection over the same table.
 *
 * Every tester's real name and photo are shown, by product decision — there
 * is no longer an "unworked with" anonymisation tier. Email, phone and
 * payment details are still never included at any stage.
 */
const DISCOVERABLE_TESTER_SELECT = {
  id: true,
  headline: true,
  bio: true,
  profession: true,
  city: true,
  countryCode: true,
  ratingAverage: true,
  ratingCount: true,
  bugsAcceptedCount: true,
  projectsCompletedCount: true,
  experienceYears: true,
  user: { select: { id: true, firstName: true, lastName: true, avatarFileId: true } },
  skills: { select: { skill: { select: { id: true, name: true, slug: true } } }, take: 8 },
  devices: {
    select: { type: true, manufacturer: true, model: true, osName: true, osVersion: true },
    take: 6,
  },
  browsers: {
    select: {
      browser: { select: { name: true } },
      browserVersion: { select: { version: true } },
    },
    take: 6,
  },
} satisfies Prisma.TesterProfileSelect

type DiscoverableTesterRow = Prisma.TesterProfileGetPayload<{
  select: typeof DISCOVERABLE_TESTER_SELECT
}>

function shapeDiscoverableTester(t: DiscoverableTesterRow) {
  const first = t.user.firstName?.trim() ?? ''
  const last = t.user.lastName?.trim() ?? ''

  return {
    id: t.id,
    displayName: [first, last].filter(Boolean).join(' ') || 'Tester',
    avatarFileId: t.user.avatarFileId,
    headline: t.headline,
    bio: t.bio,
    profession: t.profession,
    city: t.city,
    countryCode: t.countryCode,
    ratingAverage: t.ratingAverage,
    ratingCount: t.ratingCount,
    bugsAcceptedCount: t.bugsAcceptedCount,
    projectsCompletedCount: t.projectsCompletedCount,
    experienceYears: t.experienceYears,
    skills: t.skills.map((s) => s.skill),
    /**
     * The actual handset ("Samsung Galaxy S25"), not just its OS — the field
     * used to read `d.osName ?? d.type`, which discarded `manufacturer` and
     * `model` entirely and left this panel showing nothing but "Android" /
     * "iOS" tags no matter how specific the tester's own device really was.
     */
    devices: [
      ...new Set(
        t.devices.map((d) => {
          const name =
            [d.manufacturer, d.model].filter(Boolean).join(' ') ||
            d.type.charAt(0) + d.type.slice(1).toLowerCase().replace(/_/g, ' ')
          const os = [d.osName, d.osVersion].filter(Boolean).join(' ')
          return os ? `${name} (${os})` : name
        }),
      ),
    ] as string[],
    /**
     * Browser coverage, as "Chrome 128" — the version is kept because it is
     * the whole point of the field: "can this person test the browser we are
     * about to ship on" is not answerable from the name alone. Deduplicated,
     * since one browser registered against two operating systems is still one
     * browser as far as a customer choosing a tester is concerned.
     */
    browsers: [
      ...new Set(
        t.browsers
          .map((b) => [b.browser?.name, b.browserVersion?.version].filter(Boolean).join(' '))
          .filter(Boolean),
      ),
    ] as string[],
  }
}

/**
 * The account behind a tester a customer may see: live, and still a tester.
 * A profile outlives a role change, so the role is checked here too.
 */
const DISCOVERABLE_ACCOUNT = {
  deletedAt: null,
  status: UserStatus.ACTIVE,
  role: Role.TESTER,
} satisfies Prisma.UserWhereInput

export async function discoverTesters(query: {
  page: number
  limit: number
  search?: string
  countryCode?: string
  skills?: string[]
}) {
  const where = discoverableTesterWhere(query)

  const [items, total] = await Promise.all([
    prisma.testerProfile.findMany({
      where,
      select: DISCOVERABLE_TESTER_SELECT,
      orderBy: [
        { ratingAverage: { sort: 'desc', nulls: 'last' } },
        { bugsAcceptedCount: 'desc' },
        { id: 'asc' },
      ],
      ...toSkipTake(query),
    }),
    prisma.testerProfile.count({ where }),
  ])

  return {
    items: items.map(shapeDiscoverableTester),
    meta: buildMeta(query, total),
  }
}

/**
 * One row of the crowd, for the profile page a card in `discoverTesters`
 * links to. Same visibility rule as the list — verified testers only, same
 * fields — just a single record instead of a page.
 */
export async function getDiscoverableTester(testerId: string) {
  const tester = await prisma.testerProfile.findFirst({
    where: {
      id: testerId,
      status: TesterStatus.ACTIVE,
      user: DISCOVERABLE_ACCOUNT,
    },
    select: DISCOVERABLE_TESTER_SELECT,
  })
  if (!tester) throw new NotFoundError('Tester')
  return shapeDiscoverableTester(tester)
}

/** Every organisation a user belongs to, for scoping their own reads. */
export async function organisationIdsForUser(userId: string): Promise<string[]> {
  const memberships = await prisma.organisationMember.findMany({
    where: { userId, organisation: { deletedAt: null } },
    select: { organisationId: true },
  })
  return memberships.map((m) => m.organisationId)
}

/**
 * What a tester has done FOR THE CALLER'S ORGANISATION — never for anyone
 * else's.
 *
 * The aggregate counts on a discoverable profile ("projects completed",
 * "bugs accepted") are platform-wide and safe because they are just numbers.
 * Naming the work is different: a project title identifies a client and what
 * they were building, so returning this tester's whole history would leak
 * one customer's roadmap to another simply because they hired the same
 * freelancer. The `organisationId` filter is the entire privacy boundary
 * here, and it is applied in the query rather than after it.
 *
 * The answer this exists to give is "has this tester worked with US before,
 * and how did it go" — which is answerable without naming anyone else.
 */
export async function getTesterEngagementsForOrganisation(
  testerProfileId: string,
  /**
   * Which organisations' projects count as the caller's.
   *
   * `null` means every project, and is ONLY ever passed for an admin-side
   * caller, who has no organisation memberships to scope by and is entitled
   * to the whole picture. It is a distinct value rather than an empty array
   * on purpose: an empty array is a customer who belongs to nothing, and
   * must stay empty rather than silently widening to "all".
   */
  organisationIds: readonly string[] | null,
  authorId: string,
  /** The admin-side caller's own project scope (`projectScope`), so a Sub-Admin
   *  without `project.read`, or held to their assigned projects, is not shown
   *  projects their Projects list hides. */
  projectWhere: Prisma.ProjectWhereInput = {},
) {
  if (organisationIds !== null && organisationIds.length === 0) return []

  /*
    A customer only reaches testers the crowd directory shows. An admin-side
    caller reaches any tester: the admin record rates past work from this
    list, and a tester suspended since still did that work.
  */
  const tester = await prisma.testerProfile.findFirst({
    where:
      organisationIds === null
        ? { id: testerProfileId }
        : { id: testerProfileId, status: TesterStatus.ACTIVE, user: DISCOVERABLE_ACCOUNT },
    select: { userId: true },
  })
  if (!tester) throw new NotFoundError('Tester')

  const assignments = await prisma.projectAssignment.findMany({
    where: {
      testerId: tester.userId,
      project: {
        ...(organisationIds === null ? {} : { organisationId: { in: [...organisationIds] } }),
        deletedAt: null,
        AND: [projectWhere],
      },
    },
    select: {
      status: true,
      invitedAt: true,
      respondedAt: true,
      completedAt: true,
      project: { select: { id: true, reference: true, title: true } },
      build: { select: { id: true, name: true, testType: true } },
    },
    orderBy: { invitedAt: 'desc' },
    take: 50,
  })

  /**
   * Bugs this tester filed on those same BUILDS, counted per (project,
   * build) rather than per project — a tester can now hold two engagement
   * rows for one project (one per build), and without the build in the key
   * both would show the same, non-build-specific total.
   * Grouped in one query rather than counted per row — a customer with a
   * long history with one tester would otherwise cost a query per project.
   */
  const projectIds = [...new Set(assignments.map((a) => a.project.id))]
  const bugCounts =
    projectIds.length === 0
      ? []
      : await prisma.bug.groupBy({
          by: ['projectId', 'buildId'],
          where: { projectId: { in: projectIds }, reportedById: tester.userId, deletedAt: null },
          _count: { _all: true },
        })
  const bugsByEngagement = new Map(
    bugCounts.map((b) => [`${b.projectId}:${b.buildId}`, b._count._all]),
  )

  /**
   * Existing ratings this caller has already left, so the UI can offer to
   * rate work that has not been rated and say so where it has. The API would
   * reject a duplicate anyway (one author, one subject, one project); this
   * just stops the offer being made in the first place.
   */
  const ratedProjectIds = new Set(
    (
      await prisma.rating.findMany({
        where: {
          authorId,
          subjectUserId: tester.userId,
          projectId: { in: projectIds },
        },
        select: { projectId: true },
      })
    ).flatMap((r) => (r.projectId ? [r.projectId] : [])),
  )

  return assignments.map((a) => ({
    status: a.status,
    invitedAt: a.invitedAt,
    respondedAt: a.respondedAt,
    completedAt: a.completedAt,
    project: a.project,
    build: a.build,
    bugsReported: bugsByEngagement.get(`${a.project.id}:${a.build.id}`) ?? 0,
    /**
     * The subject of a rating is the person, not the profile. Returned here
     * rather than on the public profile shape because this list is already
     * scoped to work done for the caller — precisely the people they are
     * entitled to rate.
     */
    testerUserId: tester.userId,
    alreadyRated: ratedProjectIds.has(a.project.id),
  }))
}

function discoverableTesterWhere(query: {
  search?: string
  countryCode?: string
  skills?: string[]
}): Prisma.TesterProfileWhereInput {
  return {
    /**
     * Only verified testers are discoverable. An applicant or a rejected
     * account is platform-internal state a client has no business browsing.
     */
    status: TesterStatus.ACTIVE,
    user: DISCOVERABLE_ACCOUNT,
    ...(query.countryCode ? { countryCode: query.countryCode } : {}),
    ...(query.skills?.length
      ? { skills: { some: { skill: { slug: { in: query.skills } } } } }
      : {}),
    /**
     * NAME IS MATCHED HERE. EMAIL IS NOT, AND THE ASYMMETRY IS THE POINT.
     *
     * This used to match neither, reasoning that it "would let a client
     * confirm whether a specific person is on the platform". That protected
     * nothing: `shapeDiscoverableTester` returns `displayName` for every row,
     * so a client can already read the full name of every verified tester by
     * paging this same list. Withholding name from the search box only made
     * the directory hard to use — you could see someone on a card and then
     * fail to find them by typing what the card said.
     *
     * An email is different in kind: it appears nowhere in this view, so
     * matching one would turn the box into an oracle for "does this address
     * belong to a tester" — a fact the client cannot otherwise obtain, and a
     * useful one to an attacker. It stays out.
     *
     * One clause per search TERM, each of which must match SOME column — the
     * pattern `searchTerms` exists for. Matching the whole string against each
     * column on its own would mean "Hrvoje Nikolic" found nothing, because no
     * column holds a full name.
     */
    ...(() => {
      const terms = searchTerms(query.search)
      if (terms.length === 0) return {}
      return {
        AND: terms.map((term) => ({
          OR: [
            { user: { firstName: { contains: term, mode: 'insensitive' as const } } },
            { user: { lastName: { contains: term, mode: 'insensitive' as const } } },
            { headline: { contains: term, mode: 'insensitive' as const } },
            { profession: { contains: term, mode: 'insensitive' as const } },
            {
              skills: {
                some: { skill: { name: { contains: term, mode: 'insensitive' as const } } },
              },
            },
          ],
        })),
      }
    })(),
  }
}
