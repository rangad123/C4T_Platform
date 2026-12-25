import { z } from 'zod'
import {
  ProjectStatus,
  ProjectPriority,
  AssignmentStatus,
  BuildStatus,
  BugFieldType,
} from '@prisma/client'
import { paginationQuery } from '../../lib/pagination.js'
import { ISO_COUNTRY_CODES } from '../../lib/iso-countries.js'
import { ISO_639_1_CODES } from '../../lib/languages.js'

export const PROJECT_SORT_FIELDS = [
  'createdAt',
  'updatedAt',
  'title',
  'status',
  'priority',
  'startDate',
  'endDate',
] as const

/** Comma-separated assignment statuses, e.g. `ACCEPTED,ACTIVE`. */
const assignmentStatusList = z
  .string()
  .optional()
  .transform((v) =>
    v
      ? v
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined,
  )
  .pipe(z.array(z.nativeEnum(AssignmentStatus)).optional())

/**
 * The tester's own roster rows. `status` takes several, so a page that needs
 * only the live rows asks for those rather than reading the newest page of
 * every row and filtering it: a tester with more rows than one page lost the
 * older live ones (the bug form and timesheets then had nothing to offer).
 */
export const myAssignmentsQuery = paginationQuery.extend({ status: assignmentStatusList })

export const listProjectsQuery = paginationQuery.extend({
  status: z.nativeEnum(ProjectStatus).optional(),
  priority: z.nativeEnum(ProjectPriority).optional(),
  organisationId: z.string().cuid().optional(),
  /** Projects a given tester (User.id) has ever been assigned to — the Tester Details "work history". */
  testerId: z.string().cuid().optional(),
  /**
   * Narrows `testerId` to particular assignment statuses. Comma-separated.
   *
   * Without it `testerId` keeps its documented "ever assigned" meaning, which
   * is what a work history wants. Callers that mean "is on this project NOW"
   * pass the roster statuses — the transactions form does, so that crediting
   * a tester's wallet never offers a project they were REMOVED from or only
   * ever INVITED to as somewhere to send money.
   */
  testerAssignmentStatus: assignmentStatusList,
  search: z.string().trim().max(160).optional(),
  sort: z.enum(PROJECT_SORT_FIELDS).optional(),
})

const isoCountry = z
  .string()
  .trim()
  .length(2)
  .toUpperCase()
  .refine((c) => ISO_COUNTRY_CODES.has(c), 'Not a valid ISO 3166-1 country code')
/*
  Checked against the ISO 639-1 set, not merely two characters long.

  `isoCountry` above has always refined against `ISO_COUNTRY_CODES`, and
  `testers.schema.ts` already refines a tester's languages against
  `ISO_639_1_CODES` — a project's languages were the one place that only
  measured the length, so `targetLanguages=zz` was stored and offered as a
  tester requirement nobody can satisfy. `lib/admin/locales.ts` on the web
  side states that the API validates both; now it does.
*/
const isoLanguage = z
  .string()
  .trim()
  .length(2)
  .toLowerCase()
  .refine((code) => ISO_639_1_CODES.has(code), 'Not a recognised ISO 639-1 language code')

export const createProjectSchema = z
  .object({
    /** Admin must supply this; for a Customer it is inferred from membership. */
    organisationId: z.string().cuid().optional(),
    title: z.string().trim().min(3).max(200),
    summary: z.string().trim().max(2000).optional(),
    instructions: z.string().trim().max(20_000).optional(),
    priority: z.nativeEnum(ProjectPriority).default(ProjectPriority.NORMAL),
    platformTargets: z.array(z.string().trim().min(1).max(40)).max(20).default([]),
    targetCountries: z.array(isoCountry).max(60).default([]),
    targetLanguages: z.array(isoLanguage).max(40).default([]),
    maxTesters: z.coerce.number().int().min(1).max(10_000).optional(),
    testersCanSeeOtherBugs: z.boolean().optional(),
    startDate: z.coerce.date().optional(),
    endDate: z.coerce.date().optional(),
    /** Logo of the app under test, uploaded under the PROJECT_LOGO scope. */
    logoFileId: z.string().cuid().nullable().optional(),
  })
  .refine((d) => !d.startDate || !d.endDate || d.endDate >= d.startDate, {
    message: 'End date must be on or after the start date',
    path: ['endDate'],
  })

export const updateProjectSchema = z.object({
  title: z.string().trim().min(3).max(200).optional(),
  summary: z.string().trim().max(2000).optional(),
  instructions: z.string().trim().max(20_000).optional(),
  priority: z.nativeEnum(ProjectPriority).optional(),
  platformTargets: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
  targetCountries: z.array(isoCountry).max(60).optional(),
  targetLanguages: z.array(isoLanguage).max(40).optional(),
  maxTesters: z.coerce.number().int().min(1).max(10_000).nullable().optional(),
  testersCanSeeOtherBugs: z.boolean().optional(),
  logoFileId: z.string().cuid().nullable().optional(),
  startDate: z.coerce.date().nullable().optional(),
  endDate: z.coerce.date().nullable().optional(),
  progressPercent: z.coerce.number().int().min(0).max(100).optional(),
})

export const changeProjectStatusSchema = z.object({
  status: z.nativeEnum(ProjectStatus),
  note: z.string().trim().max(1000).optional(),
})

export const addMaterialSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    description: z.string().trim().max(2000).optional(),
    fileId: z.string().cuid().optional(),
    url: z.string().trim().url().max(2000).optional(),
    /** Defaults to the project's default build when omitted. */
    buildId: z.string().cuid().optional(),
  })
  .refine((d) => !!d.fileId || !!d.url, {
    message: 'Provide either an uploaded file or a URL',
    path: ['fileId'],
  })

export const addFeatureSchema = z.object({
  name: z.string().trim().min(1).max(120),
  /** Defaults to the project's default build when omitted. */
  buildId: z.string().cuid().optional(),
})

export const assignTestersSchema = z.object({
  testerIds: z.array(z.string().cuid()).min(1).max(200),
  notes: z.string().trim().max(1000).optional(),
  /** Defaults to the project's default build when omitted. */
  buildId: z.string().cuid().optional(),
  /**
   * What each tester is being asked to cover, keyed by `testerId`.
   *
   * Entirely optional, and sparse: a tester with no entry is invited exactly
   * as before. That keeps the older invite panel — which posts `testerIds`
   * and nothing else — working untouched.
   *
   * The ids name rows the TESTER owns (`TesterDevice` / `TesterBrowser`), not
   * catalog entries, and the service verifies that ownership before writing.
   * Naming someone else's handset is the obvious way to abuse this.
   */
  configurations: z
    .array(
      z.object({
        testerId: z.string().cuid(),
        deviceId: z.string().cuid().nullable().optional(),
        browserId: z.string().cuid().nullable().optional(),
      }),
    )
    .max(200)
    .optional(),
})

/** `GET /projects/:id` and `GET /projects/:id/features` — which build to scope to. */
export const projectBuildQuery = z.object({
  buildId: z.string().cuid().optional(),
})

const isoCountryList = z.array(isoCountry).max(60)
const isoLanguageList = z.array(isoLanguage).max(40)

/**
 * Full Build Details edit — §6 of the platform UX brief. Every field is
 * optional so a caller can PATCH just the one panel it owns (a rename vs.
 * the full details form send different subsets), matching how
 * `updateProjectSchema` already works for the project-level brief.
 */
export const updateBuildSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  status: z.nativeEnum(BuildStatus).optional(),
  testType: z.string().trim().max(120).nullable().optional(),
  description: z.string().trim().max(4000).nullable().optional(),
  appUrl: z.string().trim().url().max(2000).nullable().optional(),
  releaseNotes: z.string().trim().max(10_000).nullable().optional(),
  instructions: z.string().trim().max(20_000).nullable().optional(),
  specialRequirements: z.string().trim().max(4000).nullable().optional(),
  targetDevices: z.array(z.string().trim().min(1).max(80)).max(40).optional(),
  targetBrowsers: z.array(z.string().trim().min(1).max(80)).max(40).optional(),
  targetOperatingSystems: z.array(z.string().trim().min(1).max(80)).max(40).optional(),
  targetCountries: isoCountryList.optional(),
  targetLanguages: isoLanguageList.optional(),
  maxTesters: z.coerce.number().int().min(1).max(10_000).nullable().optional(),
  testersCanSeeOtherBugs: z.boolean().nullable().optional(),
  startDate: z.coerce.date().nullable().optional(),
  endDate: z.coerce.date().nullable().optional(),
  testDocumentFileId: z.string().cuid().nullable().optional(),
  /** §36 — whether this build's bug form carries the client's extra fields. */
  bugCustomizationEnabled: z.boolean().optional(),
})

/**
 * Creating a build takes the same fields as editing one, with `name` required.
 *
 * It used to accept only the name, which forced callers to POST and then
 * immediately PATCH everything else. Two writes with no transaction between
 * them meant a failure on the second left a build that existed but had none
 * of the details the user filled in — and the client had already navigated.
 * Accepting the whole thing at once makes creation succeed or fail as one
 * operation, with no extra endpoint.
 */
export const createBuildSchema = updateBuildSchema.extend({
  name: z.string().trim().min(1).max(120),
})

/**
 * Tester responding to an invitation (§2.3). `buildId` names WHICH
 * invitation — a tester can hold one `ProjectAssignment` row per build on
 * this project, so `(projectId, testerId)` alone no longer identifies one.
 */
export const respondToAssignmentSchema = z.object({
  buildId: z.string().cuid(),
  response: z.enum([AssignmentStatus.ACCEPTED, AssignmentStatus.DECLINED]),
  notes: z.string().trim().max(1000).optional(),
})

/** Same `buildId` requirement as above, for the admin-side status change. */
export const updateAssignmentSchema = z.object({
  buildId: z.string().cuid(),
  status: z.nativeEnum(AssignmentStatus),
  notes: z.string().trim().max(1000).optional(),
})

export const projectIdParam = z.object({ id: z.string().cuid() })
export const materialParam = z.object({ id: z.string().cuid(), materialId: z.string().cuid() })
export const featureParam = z.object({ id: z.string().cuid(), featureId: z.string().cuid() })

/** §38 — the Add Custom Bug Field modal. */
export const addBugCustomFieldSchema = z.object({
  name: z.string().trim().min(1).max(80),
  type: z.nativeEnum(BugFieldType),
  /**
   * Only meaningful for SELECT / RADIO / CHECKBOX. The service drops them for
   * other types and refuses a choice field with none, so this only bounds the
   * size.
   */
  options: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
  isRequired: z.boolean().optional(),
  buildId: z.string().cuid().optional(),
})

export const bugCustomFieldParam = z.object({
  id: z.string().cuid(),
  fieldId: z.string().cuid(),
})
export const assignmentParam = z.object({ id: z.string().cuid(), testerId: z.string().cuid() })
export const buildParam = z.object({ id: z.string().cuid(), buildId: z.string().cuid() })

export type ListProjectsQuery = z.infer<typeof listProjectsQuery>
