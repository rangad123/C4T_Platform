import type { ReactNode } from 'react'
import { notFound } from 'next/navigation'
import { Avatar } from '@/components/admin/Avatar'
import { Pagination } from '@/components/ds/admin/Pagination'
import { DetailShell } from '@/components/admin/DetailShell'
import { InboxList } from '@/components/admin/communication/InboxList'
import { MarkReadOnView } from '@/components/admin/communication/MarkReadOnView'
import {
  buildAnnouncementItems,
  loadBroadcastReads,
  type BroadcastReads,
} from '@/lib/communication/inbox'
import { Modal } from '@/components/admin/Modal'
import { ConfirmSubmit } from '@/components/admin/ConfirmSubmit'
import { Panel } from '@/components/admin/Panel'
import Link from 'next/link'
import { DownloadLink } from '@/components/admin/DownloadLink'
import { InlineFileUpload } from '@/components/admin/InlineFileUpload'
import { SectionTabs, resolveSection } from '@/components/admin/SectionTabs'
import { ProjectTriage, TRIAGE_TAB } from '@/components/triage/workspace/ProjectTriage'
import { DescriptionList, type DescriptionItem } from '@/components/admin/DescriptionList'
import { StatusBadge, SeverityBadge } from '@/components/admin/StatusBadge'
import { Table, type TableColumn } from '@/components/ds/admin/Table'
import { EmptyState } from '@/components/ds/admin/EmptyState'
import { Badge } from '@/components/ds/core/Badge'
import { Button } from '@/components/ds/core/Button'
import { SubmitButton } from '@/components/ds/core/SubmitButton'
import { Icon } from '@/components/ds/core/Icon'
import { Field } from '@/components/ds/forms/Field'
import { Input } from '@/components/ds/forms/Input'
import { Select } from '@/components/ds/forms/Select'
import { Textarea } from '@/components/ds/forms/Textarea'
import { Checkbox } from '@/components/ds/forms/Checkbox'
import { TrackedForm } from '@/components/ds/forms/TrackedForm'
import { BuildBugVisibilityField } from '@/components/projects/BuildBugVisibilityField'
import { serverFetch, serverFetchOrNull } from '@/lib/api/server'
import { loadList, parsePage } from '@/lib/admin/list'
import { requireRole } from '@/lib/auth/session'
import { ApiError } from '@/lib/api/types'
import { formatDate, formatDateTime, personName, titleCase } from '@/lib/admin/format'
import { isSuspended, SUSPENDED_MESSAGE, SUSPENDED_NOTICE } from '@/lib/suspended-organisation'
import { bugHref } from '@/lib/admin/bug-back'
import {
  ProjectBugFilters,
  parseProjectBugFilters,
  projectBugApiQuery,
  projectBugsFiltered,
  setProjectBugParams,
  NO_BUG_FILTERS,
  lastEditedColumn,
} from '@/components/bug-tracker/ProjectBugFilters'
import { CASE_PAGE_SIZE, casePageHref, formatMinutes } from '@/lib/testing/workflow'
import { BuildSwitcher } from '@/components/projects/BuildSwitcher'
import {
  BUILD_STATUSES,
  PROJECT_PRIORITIES,
  allowedTransitions,
  isProjectPriority,
  type AnnouncementRow,
  type BugCustomFieldRow,
  type BuildDetail,
  type BuildSummary,
  type ProjectBugRow,
  type ProjectDetail,
  type ProjectMaterial,
  type ProjectRatingRow,
  type BadgeOption,
  type TestCaseRow,
  type ProjectReportSummary,
  BUG_FIELD_TYPE_LABEL,
} from './constants'
import { BugBreakdownView } from '@/components/bug-tracker/BugBreakdownView'
import {
  ProjectBugAnalytics,
  type ProjectBugAnalyticsData,
} from '@/components/bug-tracker/ProjectBugAnalytics'
import { CustomFieldForm } from '@/components/projects/CustomFieldForm'
import { Notice, type NoticeCopy } from '@/components/admin/Notice'
import { BarChart } from '@/components/admin/charts/BarChart'
import { DonutChart } from '@/components/admin/charts/DonutChart'
import {
  addFeature,
  addMaterial,
  changeProjectStatus,
  createBuild,
  removeFeature,
  removeMaterial,
  renameBuild,
  updateBuild,
  updateProjectBrief,
  updateProjectDelivery,
  setBugCustomization,
  addBugCustomField,
  removeBugCustomField,
} from './actions'
/*
 * The one rating action, shared with the tester's own profile page. Imported
 * across rather than copied so both doors post the same body to the same
 * endpoint and cannot drift apart.
 */
import { rateTesterAction, awardBadgeAction } from '../../crowdtesters/[id]/actions'
import { INVITE_NOTICES, InviteTeamMemberForm } from '../../organisation/InviteTeamMemberForm'
import { MultiSelect } from '@/components/admin/MultiSelect'
import { TEST_TYPE_OPTIONS } from '@/lib/testing/test-types'
import { loadTargetOptions, catalogHint } from '@/lib/catalog/target-options'
import { countryOptions } from '@/lib/geo/source'

const ROOT = { label: 'Customer', href: '/app/customer' }
const BUGS_PER_PAGE = 25

/**
 * `/app/customer/projects/[id]` — the customer's own project workbench.
 *
 * Subset of `admin/projects/[id]/page.tsx`: same shell, same section-gated
 * fetch pattern (each Promise.all entry conditional on the active tab, so
 * opening one tab never waits on another's data), same `capabilities.*`
 * flags from the API (already generic per-caller — no new logic needed
 * here). Drops the Testers tab (`project:assign_testers` never applies to a
 * customer, `canAssignTesters` is always false) and Settings/Archive
 * (`project.delete` never applies either).
 */

/**
 * Strips zero-count categories out of a distribution.
 *
 * `reports/by-build` returns every enum member, including the ones with no
 * bugs — so a status chart would draw ten bars, eight of them empty. The
 * project-level endpoint already omits zeros, so dropping them here makes the
 * two views read the same.
 */
function dropZeros(counts: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(counts).filter(([, value]) => value > 0))
}

const NOTICES: Record<string, NoticeCopy> = {
  ...INVITE_NOTICES,
  ...SUSPENDED_NOTICE,
  created: {
    tone: 'success',
    message: 'Your project is set up. Testing can begin once it is approved.',
  },
  'build-incomplete': {
    tone: 'warning',
    message:
      'The project was created, but its first build still needs its details. Open Build details to finish it.',
  },
  'field-added': { tone: 'success', message: 'That field is now on the bug form for this build.' },
  'field-removed': { tone: 'success', message: 'That field has been removed.' },
  'delivery-saved': { tone: 'success', message: 'The delivery details have been saved.' },
  'material-removed': { tone: 'success', message: 'That material has been removed.' },
  'feature-added': { tone: 'success', message: 'The feature has been added.' },
  'feature-removed': { tone: 'success', message: 'The feature has been removed.' },
  'feature-conflict': {
    tone: 'error',
    message: 'This build already has a feature with that name.',
  },
  'delivery-forbidden': { tone: 'error', message: 'Those details are not yours to change.' },
  'delivery-invalid': { tone: 'error', message: 'Those values were not accepted.' },
  'delivery-missing': { tone: 'error', message: 'This project no longer exists.' },
  'delivery-conflict': {
    tone: 'error',
    message: 'Those details could not be saved. Reload the page.',
  },
  'delivery-failed': {
    tone: 'error',
    message: 'The delivery details could not be saved. Try again.',
  },
  'material-forbidden': { tone: 'error', message: 'That material is not yours to remove.' },
  'material-missing': {
    tone: 'error',
    message: 'That material no longer exists — someone may have removed it already.',
  },
  'field-missing': {
    tone: 'error',
    message: 'That field no longer exists — someone may have removed it already.',
  },
  'material-conflict': {
    tone: 'error',
    message: 'That material could not be removed. Reload the page.',
  },
  'feature-forbidden': { tone: 'error', message: 'That feature is not yours to change.' },
  'feature-invalid': { tone: 'error', message: 'That feature name was not accepted.' },
  'feature-missing': {
    tone: 'error',
    message: 'That feature no longer exists — someone may have removed it already.',
  },
  'feature-failed': { tone: 'error', message: 'The feature could not be saved. Try again.' },
  'field-forbidden': { tone: 'error', message: 'That field is not yours to remove.' },
  'field-conflict': { tone: 'error', message: 'That field could not be removed. Reload the page.' },
  'material-added': { tone: 'success', message: 'That material is attached to this build.' },
  'material-title': { tone: 'error', message: 'Give the material a title before attaching it.' },
  'material-empty': {
    tone: 'error',
    message: 'Upload a document or paste a link — a material needs one of the two.',
  },
  'material-invalid': {
    tone: 'error',
    message: 'That material was not accepted. Check the link is a full https:// URL.',
  },
  'material-failed': {
    tone: 'error',
    message: 'The material could not be attached. Try again in a moment.',
  },
  'status-changed': { tone: 'success', message: 'The project status has been updated.' },
  'status-forbidden': {
    tone: 'error',
    message: 'That move is the delivery team’s to make, not yours.',
  },
  'status-stale': {
    tone: 'warning',
    message: 'That move is no longer legal from the current status. Reload and try again.',
  },
  'status-failed': {
    tone: 'error',
    message: 'The status could not be changed. Try again in a moment.',
  },
  'field-exists': { tone: 'warning', message: 'A field with that name is already on this build.' },
  'field-invalid': {
    tone: 'error',
    message:
      'That field could not be added. A choice field needs at least one option, and options must differ.',
  },
  'field-failed': {
    tone: 'error',
    message: 'That field could not be added. Try again in a moment.',
  },
  'build-renamed': { tone: 'success', message: 'The build has been renamed.' },
  'build-name-taken': {
    tone: 'warning',
    message: 'That build name is already used on this project. Choose another name.',
  },
  'build-rename-failed': {
    tone: 'error',
    message: 'The build could not be renamed. Try again in a moment.',
  },
  'build-saved': { tone: 'success', message: 'Build details saved.' },
  'build-save-failed': {
    tone: 'error',
    message: 'Those build details could not be saved. Try again in a moment.',
  },
  'build-created': { tone: 'success', message: 'The build has been created.' },
  'build-create-failed': {
    tone: 'error',
    message: 'That build could not be created. Try again in a moment.',
  },
  'build-copied': {
    tone: 'success',
    message: 'The build was copied. Its settings are here, ready to adjust.',
  },
  'build-copy-failed': {
    tone: 'error',
    message: 'Unable to copy this build. Please try again.',
  },
  'brief-saved': { tone: 'success', message: 'The brief has been updated.' },
  'brief-save-failed': {
    tone: 'error',
    message: 'The brief could not be saved. Try again in a moment.',
  },
  'rating-saved': { tone: 'success', message: 'Thanks — your rating has been recorded.' },
  'rating-duplicate': {
    tone: 'warning',
    message: 'You have already rated this tester on this project.',
  },
  'rating-not-worked-together': {
    tone: 'warning',
    message: 'You can only rate a tester once they have actually worked on this project.',
  },
  'rating-needs-project': { tone: 'warning', message: 'Choose which work you are rating.' },
  'rating-invalid': { tone: 'warning', message: 'Give a score between 1 and 5.' },
  'rating-forbidden': { tone: 'error', message: 'You are not allowed to rate this tester.' },
  'rating-failed': {
    tone: 'error',
    message: 'That rating could not be saved. Try again in a moment.',
  },
  'badge-awarded': { tone: 'success', message: 'Thanks — that badge has been awarded.' },
  'badge-duplicate': {
    tone: 'warning',
    message: 'You have already awarded that badge to this tester on this project.',
  },
  'badge-not-worked-together': {
    tone: 'warning',
    message: 'You can only award a badge once the tester has actually worked on this project.',
  },
  'badge-invalid': { tone: 'warning', message: 'Choose a badge to award.' },
  'badge-forbidden': { tone: 'error', message: 'You are not allowed to award badges here.' },
  'badge-failed': {
    tone: 'error',
    message: 'That badge could not be awarded. Try again in a moment.',
  },
  'settings-saved': { tone: 'success', message: 'That setting has been saved.' },
  'settings-save-failed': {
    tone: 'error',
    message: 'That setting could not be saved. Try again in a moment.',
  },
}

/**
 * Overview and Summary were one view split across three places.
 *
 * "Build details" carried its own metrics panel, a separate "Summary" tab
 * carried the same build's bug breakdown from a different endpoint, and
 * "Overview" carried a third set of the same counts at project level. Bugs
 * by severity and by status were each drawn twice for the same build, from
 * two sources that could disagree, and nothing said which was authoritative.
 *
 * They are now one Dashboard: metrics and charts here, configuration in
 * Build details, and each chart drawn exactly once.
 *
 * Dashboard is deliberately first — `resolveSection` falls back to the first
 * tab, so old `?section=overview` and `?section=summary` links land here
 * rather than 404ing or rendering an empty tab.
 */
/** Wording for each score, so the number is not the only cue. */
const RATING_SCORE_LABEL: Record<number, string> = {
  5: 'Excellent',
  4: 'Good',
  3: 'Adequate',
  2: 'Below par',
  1: 'Poor',
}

const SECTIONS = [
  { value: 'dashboard', label: 'Dashboard', icon: 'line-chart' },
  { value: 'build', label: 'Build details', icon: 'clock' },
  { value: 'testers', label: 'Testers', icon: 'users' },
  { value: 'materials', label: 'Materials', icon: 'book-open' },
  { value: 'features', label: 'Features', icon: 'layout-grid' },
  { value: 'testing', label: 'Test reports', icon: 'test-tube-diagonal' },
  { value: 'bugs', label: 'Bugs', icon: 'clipboard-check' },
  TRIAGE_TAB,
  { value: 'announcements', label: 'Announcements', icon: 'message-square' },
  { value: 'settings', label: 'Settings', icon: 'settings' },
] as const

export default async function CustomerProjectDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams: Promise<{
    /** The Bug triage tab's own filters and page. */
    search?: string
    status?: string
    severity?: string
    priority?: string
    sort?: string
    order?: string
    page?: string
    triageError?: string
    /** Page of the Bugs tab. */
    bugPage?: string
    /** Page of the Test reports tab's cases. */
    casePage?: string
    /** `build` narrows the Bugs tab to the active build; absent means all of them. */
    bugScope?: string
    /** The Bugs tab's own filters — see `ProjectBugFilters`. */
    bugSearch?: string
    bugStatus?: string
    bugSeverity?: string
    bugType?: string
    bugFrom?: string
    bugTo?: string
    bugSort?: string
    bugOrder?: string
    section?: string
    edit?: string
    buildId?: string
    notice?: string
    /** The API's sentence for a refused brief or build save. */
    detail?: string
    /** The tester being rated, when the rating dialog is open. */
    rate?: string
    /** Tester id whose "award a badge" modal is open. */
    award?: string
    announcement?: string
    /** Test case id whose reports are open. See the Test reports tab. */
    case?: string
    /** Echoed back when a rename is rejected, so the attempt isn't retyped. */
    name?: string
  }>
}) {
  // Needed to tell my own ratings apart from anyone else's on this project.
  const sessionUser = await requireRole(['CUSTOMER'])
  const { id } = await params
  const resolvedSearchParams = await searchParams
  const edit = resolvedSearchParams.edit
  const buildId = resolvedSearchParams.buildId

  let project: ProjectDetail | null = null
  let loadError: 'forbidden' | 'unknown' | null = null

  try {
    project = await serverFetch<ProjectDetail>(`projects/${id}`, { query: { buildId } })
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) notFound()
    if (err instanceof ApiError && err.status === 403) loadError = 'forbidden'
    else loadError = 'unknown'
  }

  if (loadError !== null || project === null) {
    return (
      <DetailShell
        root={ROOT}
        crumbs={[
          { label: 'Projects', href: '/app/customer/projects' },
          { label: loadError === 'forbidden' ? 'Restricted' : 'Unavailable' },
        ]}
        eyebrow="Delivery"
        title={loadError === 'forbidden' ? 'Restricted' : 'Unavailable'}
      >
        {loadError === 'forbidden' ? (
          <EmptyState
            icon="lock"
            title="You don't have access to this project"
            description="This project doesn't belong to your organisation."
            action={
              <Button variant="secondary" href="/app/customer/projects">
                Back to projects
              </Button>
            }
          />
        ) : (
          <EmptyState
            icon="alert-triangle"
            title="Couldn't load this project"
            description="The projects service is unreachable. Refresh in a moment."
            action={
              <Button variant="secondary" href="/app/customer/projects">
                Back to projects
              </Button>
            }
          />
        )}
      </DetailShell>
    )
  }

  const { capabilities } = project
  const activeBuildId = project.activeBuildId

  const buildDetail = await serverFetchOrNull<BuildDetail>(
    `projects/${project.id}/builds/${activeBuildId}`,
  )
  const section = resolveSection(SECTIONS, resolvedSearchParams.section)
  const bugPage = parsePage(resolvedSearchParams.bugPage)
  const casePage = parsePage(resolvedSearchParams.casePage)
  /*
    Project-wide by default — see the same note on the admin page. The Overview
    counts every build's defects, so a build-scoped list underneath it looked
    like most of them had gone missing.
  */
  const bugsScopedToBuild = resolvedSearchParams.bugScope === 'build'
  const bugFilters = parseProjectBugFilters(resolvedSearchParams)
  const bugQueryString = (params: Record<string, string | undefined>): string => {
    const sp = new URLSearchParams({ section: 'bugs' })
    if (resolvedSearchParams.buildId) sp.set('buildId', resolvedSearchParams.buildId)
    if (bugsScopedToBuild) sp.set('bugScope', 'build')
    setProjectBugParams(sp, bugFilters)
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined) sp.delete(key)
      else sp.set(key, value)
    }
    return `/app/customer/projects/${id}?${sp.toString()}`
  }
  const bugPageHref = (target: number): string =>
    bugQueryString({ bugPage: target > 1 ? String(target) : undefined })
  const bugScopeHref = (scope: 'build' | 'project'): string =>
    bugQueryString({ bugScope: scope === 'build' ? 'build' : undefined, bugPage: undefined })
  const newBuildModalOpen = edit === 'new-build'

  // Started here so it runs alongside the batch below. Project-wide, every build.
  const bugAnalyticsPromise =
    section === 'dashboard'
      ? serverFetchOrNull<ProjectBugAnalyticsData>(`reports/by-project/${project.id}/bug-analytics`)
      : Promise.resolve(null)
  const [
    buildSummaryData,
    features,
    bugs,
    projectReport,
    projectRatings,
    reads,
    announcements,
    customFields,
    testCases,
  ] = await Promise.all([
    /**
     * Everything build-shaped on the Dashboard comes from this one endpoint.
     *
     * `BuildSummary` already carries the type and reproducibility breakdowns
     * that `reports/by-build` returns, plus test-report results and review
     * ratings that it does not — it is a superset. The Summary tab was
     * fetching the second endpoint for charts this one could already draw,
     * which is how the same build ended up with two sets of bug charts.
     */
    // Also read on Test reports, for its progress panel.
    section === 'dashboard' || section === 'testing'
      ? serverFetchOrNull<BuildSummary>(`builds/${activeBuildId}/summary`)
      : Promise.resolve(null),
    section === 'features'
      ? serverFetchOrNull<
          readonly { id: string; name: string; createdAt: string; _count: { bugs: number } }[]
        >(`projects/${project.id}/features`, { query: { buildId: activeBuildId } })
      : Promise.resolve(null),
    /*
      A page of bugs, through `loadList` so the total and page count come back
      with them. This used to ask for ten and render whatever came, so a build
      with 156 defects showed ten and offered no way to the rest — the
      dashboard said 156, the tab said 10, and nothing explained the gap.
    */
    section === 'bugs'
      ? loadList<ProjectBugRow>('bugs', {
          page: bugPage,
          limit: BUGS_PER_PAGE,
          query: {
            projectId: project.id,
            ...(bugsScopedToBuild ? { buildId: activeBuildId } : {}),
            ...projectBugApiQuery(bugFilters),
          },
        })
      : Promise.resolve(null),
    /**
     * Project-level context for the Dashboard: where the crowd is based, and
     * totals across every build rather than the selected one. Nothing here
     * overlaps the build summary above — that is the point of keeping both.
     */
    section === 'dashboard'
      ? serverFetchOrNull<ProjectReportSummary>(`reports/by-project/${project.id}`)
      : Promise.resolve(null),
    /**
     * Announcements for this project and build. The context filters are the
     * API's, so this cannot show another organisation's notices — and a
     * build-scoped announcement only appears on the build it was written for.
     */
    /**
     * Ratings already on this project, so a tester the viewer has rated shows
     * that instead of a button the API would only reject.
     */
    section === 'testers'
      ? serverFetchOrNull<readonly ProjectRatingRow[]>('ratings', {
          query: { projectId: project.id, subjectType: 'TESTER', limit: 100 },
        })
      : Promise.resolve(null),
    section === 'announcements'
      ? loadBroadcastReads()
      : Promise.resolve<BroadcastReads>({
          unreadIds: new Set<string>(),
          notificationIdFor: new Map<string, string>(),
        }),
    section === 'announcements'
      ? serverFetchOrNull<readonly AnnouncementRow[]>('communication/announcements', {
          query: { projectId: project.id, buildId: activeBuildId, limit: 50 },
        })
      : Promise.resolve(null),
    // The build's own extra bug questions (§37).
    section === 'settings'
      ? serverFetchOrNull<readonly BugCustomFieldRow[]>(`projects/${project.id}/custom-fields`, {
          query: { buildId: activeBuildId },
        })
      : Promise.resolve(null),
    /**
     * The build's test cases with their reports. Scoped by the API: a
     * customer sees every case on a build of their own project, so this is
     * the same endpoint the admin panel calls with no customer-only variant
     * to keep in step.
     */
    section === 'testing'
      ? loadList<TestCaseRow>('test-cases', {
          page: casePage,
          limit: CASE_PAGE_SIZE,
          query: { buildId: activeBuildId },
        })
      : Promise.resolve({ error: 'forbidden' as const }),
  ])
  const bugAnalytics = await bugAnalyticsPromise
  const priority = isProjectPriority(project.priority) ? project.priority : 'NORMAL'
  /**
   * What THIS reader may move the project to — not what the lifecycle allows.
   *
   * `allowedTransitions` is the platform's matrix, and the API applies a much
   * narrower rule to a customer: only from DRAFT, and only to SUBMITTED or
   * CANCELLED (`changeStatus` in `projects.service.ts`). Offering the raw
   * matrix meant a SUBMITTED project showed its owner "Approved", "Draft" and
   * "Cancelled", and every one of them came back 403 "Only the delivery team
   * can make that status change".
   *
   * CANCELLED is excluded here even from DRAFT because it has its own
   * confirmation below — see the note on that form for why it is not a peer
   * of the others under one generic button.
   *
   * The panel's empty state already says the right thing for every other
   * status; it just never got the chance to.
   */
  const transitions = allowedTransitions(project.status).filter(
    (next) => project.status === 'DRAFT' && next === 'SUBMITTED',
  )
  /**
   * Whether the brief and the priority can be changed. `canUpdate` is the
   * relation check alone; `updateProject` also refuses a customer once the
   * project is past SUBMITTED ("This project can no longer be edited"), so
   * offering the forms then led only to that refusal.
   */
  const canEditProject =
    capabilities.canUpdate && (project.status === 'DRAFT' || project.status === 'SUBMITTED')
  const detailPath = `/app/customer/projects/${project.id}`
  const closedHref = (() => {
    const sp = new URLSearchParams()
    if (section !== SECTIONS[0].value) sp.set('section', section)
    if (buildId) sp.set('buildId', buildId)
    const qs = sp.toString()
    return qs ? `${detailPath}?${qs}` : detailPath
  })()
  // A refused save carries the API's own sentence ("End date must be on or
  // after the start date"), which says what to change; "try again" does not.
  const refusal = resolvedSearchParams.detail
  const noticesWithDetail: Record<string, NoticeCopy> = refusal
    ? {
        ...NOTICES,
        'brief-save-failed': { tone: 'error', message: refusal },
        'build-save-failed': { tone: 'error', message: refusal },
        'build-rename-failed': { tone: 'error', message: refusal },
        'feature-forbidden': { tone: 'error', message: refusal },
        'field-forbidden': { tone: 'error', message: refusal },
        'settings-save-failed': { tone: 'error', message: refusal },
      }
    : NOTICES
  const briefModalOpen = edit === 'brief'
  const buildDetailsModalOpen = edit === 'build-details'
  // `updateBuild` refuses a customer once the project is past SUBMITTED, as the brief does, so the build
  // "Edit" is offered only before then. Adding a new build stays open.
  const canEditBuild =
    capabilities.canUpdate && (project.status === 'DRAFT' || project.status === 'SUBMITTED')
  // The feature list and the extra bug questions lock with the build's details; documents do not.
  const canEditScope = capabilities.canManageMaterials && canEditBuild
  const lockedNote =
    capabilities.canManageMaterials && !canEditBuild ? (
      <Muted>This project can no longer be edited. Contact your account manager.</Muted>
    ) : null
  const activeBuild = project.builds.find((b) => b.id === activeBuildId)

  /**
   * The roster, as the customer is allowed to see it.
   *
   * No email column: the API stops sending tester addresses to a customer, so
   * there is nothing to render even if this asked for one. Rating and country
   * come from the tester's profile and are what a client actually uses to
   * judge coverage.
   */
  /**
   * Who this viewer has already rated on this project.
   *
   * Filtered to their OWN ratings: the list carries every rating they may
   * see, and someone else's rating of the same tester does not use up their
   * turn.
   */
  const ratedByMe = new Set(
    (projectRatings ?? [])
      .filter((r) => r.author?.id === sessionUser.id && r.subjectUser?.id)
      .map((r) => r.subjectUser!.id),
  )

  /** Mirrors `assertWorkedTogether` on the API: an invitation is not work. */
  const RATEABLE = new Set(['ACCEPTED', 'ACTIVE', 'COMPLETED'])

  // The assignment the rating dialog is open for, if any.
  /**
   * Read-only on purpose. Writing test cases and assigning testers is the
   * delivery team's job, so a customer gets what the checks returned and
   * none of the controls that produce them.
   */
  const testCaseColumns: readonly TableColumn<TestCaseRow>[] = [
    {
      key: 'title',
      header: 'Test case',
      render: (row) => row.title,
      renderSecondary: (row) => row.feature ?? undefined,
    },
    {
      key: 'result',
      header: 'Latest result',
      render: (row) => {
        // Reports come back newest first, so the head of the list is current.
        const latest = row.reports[0]
        return latest ? <StatusBadge status={latest.result} /> : <Muted>Not tested</Muted>
      },
      renderSecondary: (row) =>
        row.reports[0]
          ? `${personName(row.reports[0].tester)} · ${formatDate(row.reports[0].createdAt)}`
          : undefined,
    },
    {
      key: 'assigned',
      header: 'Assigned',
      align: 'right',
      render: (row) => String(row.assignments.length),
    },
    {
      key: 'reports',
      header: 'Reports',
      align: 'right',
      /*
        A link, not a number.

        This column rendered `String(row._count.reports)` — so the table said
        a test case had three reports and gave no way to read any of them.
        Everything worth showing (result, notes, devices, browsers, who ran it,
        and the bug it turned up) was already loaded on the row and simply not
        rendered anywhere.
      */
      render: (row) =>
        row._count.reports === 0 ? (
          <Muted>0</Muted>
        ) : (
          <Link
            href={`${casePageHref(detailPath, activeBuildId, casePage)}&case=${row.id}`}
            style={{ color: 'var(--text-brand)', textDecoration: 'underline' }}
          >
            {row._count.reports}
          </Link>
        ),
    },
  ]

  const announcementItems = buildAnnouncementItems({
    basePath: detailPath,
    announcements: announcements ?? [],
    reads,
    // Keep the tab and the build, or opening a notice would drop the reader
    // back on the project's first section against a different build.
    carry: { section: 'announcements', buildId: activeBuildId },
  })

  const openAnnouncement = resolvedSearchParams.announcement
    ? ((announcements ?? []).find((a) => a.id === resolvedSearchParams.announcement) ?? null)
    : null

  /*
    The reports are already on the row — `TestCaseRow.reports` carries result,
    notes, devices, browsers, tester and the linked bug. Opening one is a
    filter over data the page has, not another request.
  */
  const openTestCase =
    resolvedSearchParams.case && !('error' in testCases)
      ? (testCases.items.find((c) => c.id === resolvedSearchParams.case) ?? null)
      : null

  const ratingTarget = resolvedSearchParams.rate
    ? project.assignments.find((a) => a.tester.id === resolvedSearchParams.rate)
    : undefined

  /**
   * Same gate as rating: the API runs a badge award through
   * `assertWorkedTogether`, the rule behind a rating, so the two controls
   * appear together rather than offering one where the other is refused.
   */
  /**
   * The badge catalogue, for the award modal`s options. Seeded platform
   * configuration rather than per-project data, so it is fetched only where
   * the control that needs it renders.
   */
  const badgeCatalogue =
    section === 'testers' ? await serverFetchOrNull<readonly BadgeOption[]>('badges') : null

  const badgeTarget = resolvedSearchParams.award
    ? project.assignments.find((a) => a.tester.id === resolvedSearchParams.award)
    : undefined

  const testerColumns: readonly TableColumn<ProjectDetail['assignments'][number]>[] = [
    {
      key: 'tester',
      header: 'Tester',
      render: (row) => {
        const name =
          [row.tester.firstName, row.tester.lastName].filter(Boolean).join(' ') || 'Tester'
        return (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 'var(--space-3)' }}>
            <Avatar name={name} fileId={row.tester.avatarFileId ?? null} size="sm" />
            <span>{name}</span>
          </span>
        )
      },
      renderSecondary: (row) =>
        row.tester.testerProfile?.countryCode
          ? `From ${row.tester.testerProfile.countryCode}`
          : undefined,
    },
    {
      key: 'status',
      header: 'Standing',
      render: (row) => <StatusBadge status={row.status} />,
    },
    {
      key: 'rating',
      header: 'Rating',
      align: 'right',
      render: (row) => {
        const raw = row.tester.testerProfile?.ratingAverage
        if (raw == null) return '—'
        const value = Number(raw)
        return Number.isFinite(value) ? value.toFixed(1) : '—'
      },
    },
    {
      key: 'invited',
      header: 'Invited',
      align: 'right',
      render: (row) => formatDate(row.invitedAt),
      renderSecondary: (row) =>
        row.completedAt
          ? `Finished ${formatDate(row.completedAt)}`
          : row.respondedAt
            ? `Responded ${formatDate(row.respondedAt)}`
            : undefined,
    },
    /**
     * Rating the work, from the work.
     *
     * The other entry point is the tester's own profile; both post through
     * `rateTesterAction` to the same endpoint, so there is one rating system
     * with two doors rather than two implementations to keep in step.
     *
     * Hidden where the API would refuse it — already rated, or an invitation
     * never taken up — so this is never a button whose only outcome is an
     * error. `interactive` keeps the cell out of the row's own link.
     */
    {
      key: 'rate',
      header: '',
      align: 'right',
      interactive: true,
      render: (row) =>
        ratedByMe.has(row.tester.id) ? (
          <span style={{ color: 'var(--text-muted)', fontSize: 'var(--type-body-sm-size)' }}>
            Rated
          </span>
        ) : RATEABLE.has(row.status) ? (
          <Button
            href={`${detailPath}?section=testers&buildId=${activeBuildId}&rate=${row.tester.id}`}
            variant="ghost"
            size="sm"
            iconLeft="star"
          >
            Rate
          </Button>
        ) : null,
    },
    /**
     * Award a badge — the named counterpart to the score beside it. No
     * "already done" state, unlike Rate: a tester can earn several different
     * badges on one project, and only a repeat of the SAME one is refused.
     */
    {
      key: 'badge',
      header: '',
      align: 'right',
      interactive: true,
      render: (row) =>
        RATEABLE.has(row.status) ? (
          <Button
            href={`${detailPath}?section=testers&buildId=${activeBuildId}&award=${row.tester.id}`}
            variant="ghost"
            size="sm"
            iconLeft="award"
          >
            Badge
          </Button>
        ) : null,
    },
  ]

  const customFieldColumns: readonly TableColumn<BugCustomFieldRow>[] = [
    { key: 'name', header: 'Field', render: (row) => row.name },
    {
      key: 'type',
      header: 'Type',
      render: (row) => BUG_FIELD_TYPE_LABEL[row.type] ?? titleCase(row.type),
      renderSecondary: (row) => (row.isRequired ? 'Required' : undefined),
    },
    {
      key: 'options',
      header: 'Options',
      render: (row) => (row.options.length > 0 ? row.options.join(', ') : '—'),
    },
    {
      key: 'action',
      header: 'Action',
      align: 'right',
      render: (row) =>
        canEditScope ? (
          <form action={removeBugCustomField}>
            <input type="hidden" name="id" value={project.id} />
            <input type="hidden" name="buildId" value={activeBuildId} />
            <input type="hidden" name="fieldId" value={row.id} />
            {/*
              The answer count is in the question because deleting a field
              deletes its answers — a client should know they are discarding
              data, not just a label.
            */}
            <ConfirmSubmit
              question={
                row._count.values > 0
                  ? `Remove ${row.name}? ${row._count.values} answer${row._count.values === 1 ? '' : 's'} already given will go with it.`
                  : `Remove ${row.name}?`
              }
            >
              Remove
            </ConfirmSubmit>
          </form>
        ) : (
          '—'
        ),
    },
  ]

  /**
   * What the brief shows: only what Build details does not.
   *
   * Window, target countries, target languages and testing instructions used
   * to appear here AND on Build details. They are not two facts that happen
   * to agree — the wizard writes the same answers to the project and to its
   * first build, so the two panels restated one input, and after a build was
   * edited they disagreed with no way to tell which one governed. The build's
   * copy is the one that governs: it is what the tester's project page reads
   * and what each test cycle actually runs to.
   *
   * So the brief keeps what is true of the project and nothing else — who it
   * is, where it is in its lifecycle, the platforms in scope, and the ask.
   * `summary` carries the same text the removed instructions did, because the
   * wizard fills both from one field, so nothing readable is lost.
   *
   * The project's own columns are untouched and still edited by "Edit the
   * brief" — they feed the tester-facing project window and the admin CSV
   * export. That modal already sets several things this list does not show
   * (title, max testers, bug visibility); this is the same split, not a new
   * one.
   */
  const overview: DescriptionItem[] = [
    { label: 'Reference', value: <Mono>{project.reference}</Mono> },
    { label: 'Priority', value: titleCase(project.priority) },
    { label: 'Created', value: formatDate(project.createdAt) },
    { label: 'Last updated', value: formatDate(project.updatedAt) },
    { label: 'Submitted', value: formatDate(project.submittedAt) },
    { label: 'Approved', value: formatDate(project.approvedAt) },
    { label: 'Completed', value: formatDate(project.completedAt) },
    { label: 'Platform targets', value: <TokenList values={project.platformTargets} /> },
    {
      label: 'Summary',
      wide: true,
      value: project.summary ? <Prose>{project.summary}</Prose> : '',
    },
  ]

  const bugColumns: readonly TableColumn<ProjectBugRow>[] = [
    {
      key: 'title',
      header: 'Bug',
      render: (row) => row.title,
      renderSecondary: (row) => row.reference,
    },
    {
      key: 'severity',
      header: 'Severity',
      render: (row) => <SeverityBadge severity={row.severity} />,
    },
    { key: 'status', header: 'Status', render: (row) => <StatusBadge status={row.status} /> },
    // Only when the list spans them — inside a single build the column would
    // repeat the same name down every row.
    ...(bugsScopedToBuild
      ? []
      : [
          {
            key: 'build',
            header: 'Build',
            render: (row: ProjectBugRow) => row.build?.name ?? '—',
          },
        ]),
    { key: 'logged', header: 'Logged', align: 'right', render: (row) => formatDate(row.createdAt) },
    lastEditedColumn<ProjectBugRow>(),
  ]

  /* One source for every "what should this be tested on" picker — see
     `lib/catalog/target-options`. Countries come from the same list the
     location pickers use, so a project target and an address agree on what a
     country is. */
  const targets = await loadTargetOptions()
  const countries = countryOptions()
  return (
    <DetailShell
      root={ROOT}
      crumbs={[{ label: 'Projects', href: '/app/customer/projects' }, { label: project.reference }]}
      eyebrow="Delivery"
      title={project.title}
      badges={<StatusBadge status={project.status} />}
      subtitle={`${project.reference} · created ${formatDate(project.createdAt)}`}
      tabs={
        /*
         * The build picker sits ABOVE the tabs, not beside them.
         *
         * Every tab below is scoped to the selected build, so the choice is
         * not one tab's control — it frames all of them. Sharing a row with
         * the tabs also made it the first thing to wrap off a narrow screen,
         * which is the opposite of what its importance deserves.
         */
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 'var(--space-4)',
          }}
        >
          {/* Wraps: the build name is user-supplied and unbounded, and beside
              the buttons it pushed this row past a phone viewport. */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 'var(--space-3)',
              flexWrap: 'wrap',
            }}
          >
            <BuildSwitcher
              basePath={detailPath}
              builds={project.builds}
              activeBuildId={activeBuildId}
            />
            {/*
              Read-only, so available regardless of canUpdate — anyone who can
              see this project at all can see this build's own report.
              `prefetch={false}` is load-bearing: without it Next generates
              the file on hover, same as every other download button in
              this app.
            */}
            <Button
              href={`${detailPath}/download?buildId=${activeBuildId}`}
              prefetch={false}
              variant="secondary"
              size="sm"
              iconLeft="download"
            >
              Download report
            </Button>
            <Button
              href={`${detailPath}/automation?buildId=${activeBuildId}`}
              variant="secondary"
              size="sm"
            >
              Automation
            </Button>
            {/* Renaming is a build edit, which the API refuses a customer once the project is live. */}
            {canEditBuild ? (
              <Button
                href={`${detailPath}?section=${section}&buildId=${activeBuildId}&edit=rename-build`}
                variant="primary"
                size="sm"
              >
                Rename
              </Button>
            ) : null}
            {capabilities.canUpdate ? (
              <>
                <Button
                  href={`${detailPath}?section=${section}&buildId=${activeBuildId}&edit=new-build`}
                  variant="primary"
                  size="sm"
                  iconLeft="plus"
                >
                  New build
                </Button>
              </>
            ) : null}
          </div>

          <SectionTabs
            basePath={detailPath}
            tabs={SECTIONS}
            active={section}
            preserve={{ buildId }}
          />
        </div>
      }
      aside={
        /*
         * Where the two editable project panels live.
         *
         * Status and Priority were on the Dashboard, which is a place to READ
         * how the work is going — putting the controls that change it there
         * mixed reporting with administration. They sit with Build details
         * now, the tab that already exists for looking after the project
         * rather than watching it.
         *
         * "At a glance" stays on the Dashboard: it is three counts, which is
         * reporting, not administration.
         */
        section === 'build' ? (
          <>
            <Panel
              title="Status"
              description={`Now ${titleCase(project.status).toLowerCase()}. Only legal moves are listed.`}
            >
              {!capabilities.canChangeStatus ? (
                <Muted>You can read this project but not move it.</Muted>
              ) : transitions.length > 0 && isSuspended(project.organisation) ? (
                <Muted>{SUSPENDED_MESSAGE}</Muted>
              ) : transitions.length === 0 ? (
                /*
                  Empty no longer means cancelled. A customer may only submit
                  their own draft, so every other status has nothing for them
                  to do — and telling an approved project's owner that it "is
                  closed for good" would be plainly wrong.
                */
                <Muted>
                  {project.status === 'CANCELLED'
                    ? 'A cancelled project is closed for good. Raise a new one to run this scope again.'
                    : 'There is nothing for you to change from here. The delivery team moves it from now on.'}
                </Muted>
              ) : (
                <form action={changeProjectStatus} style={stackStyle}>
                  <input type="hidden" name="id" value={project.id} />
                  {/* Carried so the redirect lands back on the build being viewed. */}
                  <input type="hidden" name="buildId" value={activeBuildId} />
                  <Field label="Move to" htmlFor="status-next">
                    <Select
                      id="status-next"
                      name="status"
                      required
                      defaultValue={transitions[0]}
                      options={transitions.map((value) => ({ value, label: titleCase(value) }))}
                    />
                  </Field>
                  <Field label="Note" htmlFor="status-note" hint="Recorded on the audit trail.">
                    <Textarea
                      id="status-note"
                      name="note"
                      rows={3}
                      placeholder="Why is it moving?"
                      maxLength={1000}
                    />
                  </Field>
                  <SubmitButton variant="primary" fullWidth pendingLabel="Changing status…">
                    Change status
                  </SubmitButton>
                </form>
              )}

              {/*
                Cancelling is separate from the dropdown above on purpose.

                `CANCELLED` is terminal — the API's transition matrix gives it
                no outbound moves at all — so it is not a peer of "Submitted"
                under one generic "Change status" button, where a mis-pick
                would end the project for good. It is offered only from DRAFT,
                which is the only status a customer owns outright: nobody has
                approved it, no tester is rostered, and nothing is under way.
              */}
              {project.status === 'DRAFT' ? (
                <form
                  action={changeProjectStatus}
                  style={{
                    marginTop: 'var(--space-5)',
                    paddingTop: 'var(--space-5)',
                    borderTop: '1px solid var(--border-subtle)',
                  }}
                >
                  <input type="hidden" name="id" value={project.id} />
                  <input type="hidden" name="buildId" value={activeBuildId} />
                  <input type="hidden" name="status" value="CANCELLED" />
                  <p style={{ margin: '0 0 var(--space-4)', color: 'var(--text-secondary)' }}>
                    Changed your mind? A draft nobody has picked up yet is still yours to drop.
                  </p>
                  <ConfirmSubmit
                    question={`Cancel “${project.title}”? A cancelled project cannot be reopened — you would have to raise a new one.`}
                    confirmLabel="Yes, cancel the project"
                    /* Not "Cancel" — that would read as cancelling the project. */
                    dismissLabel="Keep it"
                    iconLeft="x"
                  >
                    Cancel this project
                  </ConfirmSubmit>
                </form>
              ) : null}
            </Panel>

            <Panel
              title="Priority and progress"
              description="Progress is the figure your delivery team reports, not a computed one."
            >
              {canEditProject ? (
                <form action={updateProjectDelivery} style={stackStyle}>
                  <input type="hidden" name="id" value={project.id} />
                  <Field label="Priority" htmlFor="priority">
                    <Select
                      id="priority"
                      name="priority"
                      defaultValue={priority}
                      options={PROJECT_PRIORITIES.map((value) => ({
                        value,
                        label: titleCase(value),
                      }))}
                    />
                  </Field>
                  <ProgressBar percent={project.progressPercent} />
                  <SubmitButton variant="secondary" fullWidth pendingLabel="Saving…">
                    Save priority
                  </SubmitButton>
                </form>
              ) : (
                <div style={stackStyle}>
                  <ProgressBar percent={project.progressPercent} />
                </div>
              )}
            </Panel>
          </>
        ) : section === 'dashboard' ? (
          <>
            <Panel title="At a glance">
              <DescriptionList
                items={[
                  { label: 'Testers on the roster', value: String(project.distinctTesterCount) },
                  { label: 'Bugs logged', value: String(project._count.bugs) },
                  { label: 'Materials attached', value: String(project._count.materials) },
                ]}
              />
            </Panel>

            {/* Customer access is per organisation, so this project's team is
                everyone in it. Owners invite from here; the list and pending
                invitations live on Organisation → Members. */}
            <Panel
              title="Team"
              description={`Everyone at ${project.organisation.name} can see this project.`}
              actions={
                capabilities.canInviteTeam ? (
                  <Button
                    href={`${detailPath}?section=${section}&buildId=${activeBuildId}&edit=invite`}
                    variant="primary"
                    size="sm"
                    iconLeft="plus"
                  >
                    Invite
                  </Button>
                ) : undefined
              }
            >
              <Link
                href="/app/customer/organisation?section=members"
                style={{ color: 'var(--text-brand)' }}
              >
                Members and pending invitations
              </Link>
            </Panel>

            {/* ── Project brief ───────────────────────────────
                In the aside rather than under the charts. Once the fields
                Build details already carried came out, what is left is nine
                short facts -- a reference, where the project sits in its
                lifecycle, the platforms in scope, and the ask. That is
                reference material, not analysis: it reads fine in a narrow
                column, whereas the charts it used to sit below genuinely
                need the width. It also fills the space that sat empty under
                "At a glance".

                Still on the Dashboard rather than Build details: these are
                facts about the project itself, and filing them under a
                single build would misattribute them. See `overview` for what
                was removed from this list and why.

                The "Edit the brief" modal stays in the main column below --
                a <dialog> renders the same wherever it sits, and the aside
                is for what is read, not for what is only sometimes open. */}
            <Panel
              title="Project brief"
              description="Facts about the project itself. Per-cycle detail is in Build details."
              actions={
                canEditProject ? (
                  <Button
                    // Carries the selected build, like every other link here.
                    // Without it, opening the brief silently reset the picker
                    // to the default build.
                    href={`${detailPath}?section=${section}&buildId=${activeBuildId}&edit=brief`}
                    variant="primary"
                    size="sm"
                  >
                    Edit
                  </Button>
                ) : undefined
              }
            >
              <DescriptionList items={overview} />
            </Panel>
          </>
        ) : undefined
      }
    >
      <Notice code={resolvedSearchParams.notice} notices={noticesWithDetail} />

      {section === 'dashboard' ? (
        <>
          {/* ── Key metrics ───────────────────────────────────────────────
              The selected build's headline numbers. Everything below reads
              as detail on these four, so they lead. */}
          <Panel
            title="Key metrics"
            description={`Where ${activeBuild?.name ?? 'this build'} stands right now.`}
          >
            {!buildSummaryData ? (
              <Muted>These metrics could not be loaded. Refresh in a moment.</Muted>
            ) : (
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))',
                  gap: 'var(--space-4)',
                }}
              >
                {[
                  { label: 'Testers', value: String(buildSummaryData.testerCount) },
                  { label: 'Bugs', value: String(buildSummaryData.bugCount) },
                  { label: 'Test cases', value: String(buildSummaryData.testCaseCount) },
                  {
                    label: 'Test completion',
                    value:
                      buildSummaryData.testCaseCompletion === null
                        ? '—'
                        : `${buildSummaryData.testCaseCompletion}%`,
                  },
                ].map((kpi) => (
                  <div
                    key={kpi.label}
                    style={{
                      padding: 'var(--space-5)',
                      border: '1px solid var(--border-default)',
                      borderRadius: 'var(--radius-card)',
                      background: 'var(--surface-raised)',
                    }}
                  >
                    <p className="c4t-eyebrow" style={{ margin: 0, color: 'var(--text-muted)' }}>
                      {kpi.label}
                    </p>
                    <p
                      style={{
                        margin: 'var(--space-2) 0 0',
                        fontSize: 'var(--type-display-sm-size)',
                        fontWeight: 'var(--fw-semibold)',
                        fontVariantNumeric: 'tabular-nums',
                      }}
                    >
                      {kpi.value}
                    </p>
                  </div>
                ))}
              </div>
            )}
          </Panel>

          {/* ── Bug overview ──────────────────────────────────────────────
              One breakdown, four cuts, from one source. This replaces the
              severity/status charts the build tab drew and the separate set
              the Summary tab drew from a different endpoint. */}
          <Panel title="Bug overview" description="How the bugs found on this build break down.">
            {!buildSummaryData ? (
              <Muted>This breakdown could not be loaded. Refresh in a moment.</Muted>
            ) : buildSummaryData.bugCount === 0 ? (
              <Muted>No bugs have been reported on this build yet.</Muted>
            ) : (
              <BugBreakdownView
                bugs={{
                  total: buildSummaryData.bugCount,
                  bySeverity: dropZeros(buildSummaryData.bugsBySeverity),
                  byStatus: dropZeros(buildSummaryData.bugsByStatus),
                  byType: dropZeros(buildSummaryData.bugsByType),
                  byReproducibility: dropZeros(buildSummaryData.bugsByReproducibility),
                }}
              />
            )}
          </Panel>

          <ProjectBugAnalytics data={bugAnalytics} />

          {/* ── Testing progress ──────────────────────────────────────────
              Execution rather than defects: what the test runs returned. */}
          <Panel
            title="Testing progress"
            description="What the test runs on this build have returned so far."
          >
            {!buildSummaryData ? (
              <Muted>Progress could not be loaded. Refresh in a moment.</Muted>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-6)' }}>
                <DonutChart
                  title="Test reports by result"
                  centerLabel={String(
                    Object.values(buildSummaryData.testReportsByResult).reduce((a, b) => a + b, 0),
                  )}
                  segments={Object.entries(buildSummaryData.testReportsByResult).map(
                    ([label, value]) => ({
                      label: titleCase(label),
                      value,
                      tone:
                        label === 'PASS'
                          ? 'success'
                          : label === 'FAIL'
                            ? 'error'
                            : label === 'BLOCKED'
                              ? 'warning'
                              : 'neutral',
                    }),
                  )}
                />
                {buildSummaryData.reviewCount > 0 ? (
                  <p
                    style={{
                      margin: 0,
                      color: 'var(--text-secondary)',
                      fontSize: 'var(--type-body-sm-size)',
                    }}
                  >
                    {buildSummaryData.reviewCount} review
                    {buildSummaryData.reviewCount === 1 ? '' : 's'}
                    {buildSummaryData.averageRating !== null
                      ? ` · average rating ${buildSummaryData.averageRating.toFixed(1)} / 5`
                      : ''}
                  </p>
                ) : null}
              </div>
            )}
          </Panel>

          {/* ── Tester participation ──────────────────────────────────────
              Project-scoped on purpose: the crowd is assembled across the
              project, and where it is based is not a per-build fact. This is
              the only thing the project report is fetched for, so nothing
              here repeats a number from the panels above. */}
          <Panel
            title="Tester participation"
            description="The crowd across every build on this project."
          >
            {!projectReport ? (
              <Muted>Participation could not be loaded. Refresh in a moment.</Muted>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-6)' }}>
                <DescriptionList
                  items={[
                    { label: 'Testers on the project', value: String(projectReport.testerCount) },
                    { label: 'Bugs across all builds', value: String(projectReport.bugs.total) },
                    { label: 'Builds', value: String(project.builds.length) },
                  ]}
                />
                {Object.keys(projectReport.testersByCountry).length > 0 ? (
                  <BarChart
                    title="Testers by country"
                    segments={Object.entries(projectReport.testersByCountry).map(
                      ([label, value]) => ({ label, value, tone: 'info' as const }),
                    )}
                  />
                ) : (
                  <Muted>No testers have been assigned yet.</Muted>
                )}
              </div>
            )}
          </Panel>

          {capabilities.canInviteTeam ? (
            <Modal
              open={edit === 'invite'}
              closedHref={closedHref}
              title={`Invite a teammate to ${project.title}`}
            >
              <InviteTeamMemberForm
                organisationId={project.organisation.id}
                projectId={project.id}
                returnTo={detailPath}
                cancelHref={closedHref}
              />
            </Modal>
          ) : null}

          {canEditProject ? (
            <Modal open={briefModalOpen} closedHref={closedHref} title="Edit the brief">
              <TrackedForm action={updateProjectBrief} style={stackStyle}>
                <input type="hidden" name="id" value={project.id} />
                <Field label="Title" htmlFor="title" required>
                  <Input
                    id="title"
                    name="title"
                    required
                    minLength={3}
                    maxLength={200}
                    defaultValue={project.title}
                  />
                </Field>
                <Field label="Summary" htmlFor="summary" hint="One or two sentences on the scope.">
                  <Textarea
                    id="summary"
                    name="summary"
                    rows={3}
                    maxLength={2000}
                    defaultValue={project.summary ?? ''}
                  />
                </Field>
                <Field
                  label="Testing instructions"
                  htmlFor="instructions"
                  hint="What a tester needs to follow. Only visible to accepted testers."
                >
                  <Textarea
                    id="instructions"
                    name="instructions"
                    rows={10}
                    maxLength={20000}
                    defaultValue={project.instructions ?? ''}
                  />
                </Field>
                <div style={fieldGridStyle}>
                  <Field
                    label="Platform targets"
                    htmlFor="platformTargets"
                    hint={'The platforms this project is tested on.'}
                  >
                    <MultiSelect
                      id="platformTargets"
                      name="platformTargets"
                      options={targets.platforms}
                      defaultValue={project.platformTargets}
                      max={40}
                    />
                  </Field>
                  <Field
                    label="Target countries"
                    htmlFor="targetCountries"
                    hint={'Search and add. Leave empty for any country.'}
                  >
                    <MultiSelect
                      id="targetCountries"
                      name="targetCountries"
                      options={countries}
                      defaultValue={project.targetCountries}
                      max={40}
                    />
                  </Field>
                  <Field
                    label="Target languages"
                    htmlFor="targetLanguages"
                    hint={'Search and add. Leave empty for any language.'}
                  >
                    <MultiSelect
                      id="targetLanguages"
                      name="targetLanguages"
                      options={targets.languages}
                      defaultValue={project.targetLanguages}
                      max={40}
                    />
                  </Field>
                  <Field label="Start date" htmlFor="startDate">
                    <Input
                      id="startDate"
                      name="startDate"
                      type="date"
                      defaultValue={toDateInput(project.startDate)}
                    />
                  </Field>
                  <Field
                    label="End date"
                    htmlFor="endDate"
                    hint="Must not fall before the start date."
                  >
                    <Input
                      id="endDate"
                      name="endDate"
                      type="date"
                      defaultValue={toDateInput(project.endDate)}
                    />
                  </Field>
                  <Field
                    label="Maximum testers"
                    htmlFor="maxTesters"
                    hint="Leave blank for no cap."
                  >
                    <Input
                      id="maxTesters"
                      name="maxTesters"
                      type="number"
                      min={1}
                      max={10000}
                      defaultValue={project.maxTesters ?? ''}
                    />
                  </Field>
                </div>
                <Checkbox
                  id="testersCanSeeOtherBugs"
                  name="testersCanSeeOtherBugs"
                  defaultChecked={project.testersCanSeeOtherBugs}
                  label="Testers can see bugs raised by others"
                  description="Off by default. When on, any tester with an accepted assignment on this project can read every bug logged against it, not just their own reports."
                />
                <div>
                  <SubmitButton variant="primary" pendingLabel="Saving…">
                    Save the brief
                  </SubmitButton>
                </div>
              </TrackedForm>
            </Modal>
          ) : null}
        </>
      ) : null}

      {section === 'build' ? (
        <>
          <Panel
            title={`Build details — ${activeBuild?.name ?? 'this build'}`}
            description="Everything specific to this test cycle. Switch builds above to see another cycle's own details."
            actions={
              canEditBuild ? (
                <Button
                  href={`${detailPath}?section=build&buildId=${activeBuildId}&edit=build-details`}
                  variant="primary"
                  size="sm"
                >
                  Edit
                </Button>
              ) : undefined
            }
          >
            {!buildDetail ? (
              <Muted>Build details could not be loaded. Refresh in a moment.</Muted>
            ) : (
              <DescriptionList
                items={[
                  { label: 'Status', value: <StatusBadge status={buildDetail.status} /> },
                  { label: 'Test type', value: buildDetail.testType ?? '—' },
                  {
                    label: 'Window',
                    value: `${formatDate(buildDetail.startDate)} to ${formatDate(buildDetail.endDate)}`,
                  },
                  {
                    label: 'Maximum testers',
                    value: buildDetail.maxTesters ? String(buildDetail.maxTesters) : 'No cap',
                  },
                  {
                    label: 'Testers can see others’ bugs',
                    value:
                      buildDetail.testersCanSeeOtherBugs === null
                        ? 'Inherits from the project'
                        : buildDetail.testersCanSeeOtherBugs
                          ? 'Yes'
                          : 'No',
                  },
                  {
                    label: 'Application / website URL',
                    value: buildDetail.appUrl ? (
                      <a
                        href={buildDetail.appUrl}
                        target="_blank"
                        rel="noreferrer"
                        style={{
                          color: 'var(--text-brand)',
                          textDecoration: 'underline',
                          textUnderlineOffset: 3,
                        }}
                      >
                        {buildDetail.appUrl}
                      </a>
                    ) : (
                      '—'
                    ),
                  },
                  {
                    label: 'Test document',
                    value: buildDetail.testDocument ? (
                      <DownloadLink
                        fileId={buildDetail.testDocument.id}
                        name={buildDetail.testDocument.originalName}
                        basePath="/app/customer/download"
                        available={buildDetail.testDocument.isComplete}
                      />
                    ) : (
                      '—'
                    ),
                  },
                  {
                    label: 'Target countries',
                    value: <TokenList values={buildDetail.targetCountries} />,
                  },
                  {
                    label: 'Target languages',
                    value: <TokenList values={buildDetail.targetLanguages} uppercase={false} />,
                  },
                  {
                    label: 'Target devices',
                    value: <TokenList values={buildDetail.targetDevices} uppercase={false} />,
                  },
                  {
                    label: 'Target browsers',
                    value: <TokenList values={buildDetail.targetBrowsers} uppercase={false} />,
                  },
                  {
                    label: 'Target operating systems',
                    value: (
                      <TokenList values={buildDetail.targetOperatingSystems} uppercase={false} />
                    ),
                  },
                  {
                    label: 'Features',
                    wide: true,
                    value: buildDetail.description ? <Prose>{buildDetail.description}</Prose> : '',
                  },
                  {
                    label: 'Testing instructions',
                    wide: true,
                    value: buildDetail.instructions ? (
                      <Prose>{buildDetail.instructions}</Prose>
                    ) : (
                      ''
                    ),
                  },
                  {
                    label: 'Special requirements',
                    wide: true,
                    value: buildDetail.specialRequirements ? (
                      <Prose>{buildDetail.specialRequirements}</Prose>
                    ) : (
                      ''
                    ),
                  },
                  {
                    label: 'Release notes',
                    wide: true,
                    value: buildDetail.releaseNotes ? (
                      <Prose>{buildDetail.releaseNotes}</Prose>
                    ) : (
                      ''
                    ),
                  },
                ]}
              />
            )}
          </Panel>
        </>
      ) : null}

      {canEditBuild && buildDetail ? (
        <Modal open={buildDetailsModalOpen} closedHref={closedHref} title="Edit build details">
          <TrackedForm action={updateBuild} style={stackStyle}>
            <input type="hidden" name="id" value={project.id} />
            <input type="hidden" name="buildId" value={activeBuildId} />
            <input type="hidden" name="section" value={section} />
            <Field label="Name" htmlFor="build-name">
              <Input id="build-name" name="name" maxLength={120} defaultValue={buildDetail.name} />
            </Field>
            <div style={fieldGridStyle}>
              <Field label="Status" htmlFor="build-status">
                <Select
                  id="build-status"
                  name="status"
                  defaultValue={buildDetail.status}
                  options={BUILD_STATUSES.map((v) => ({ value: v, label: titleCase(v) }))}
                />
              </Field>
              <Field label="Test type" htmlFor="build-testType">
                <Select
                  id="build-testType"
                  name="testType"
                  defaultValue={buildDetail.testType ?? ''}
                  options={TEST_TYPE_OPTIONS}
                />
              </Field>
              <Field label="Start date" htmlFor="build-startDate">
                <Input
                  id="build-startDate"
                  name="startDate"
                  type="date"
                  defaultValue={toDateInput(buildDetail.startDate)}
                />
              </Field>
              <Field label="End date" htmlFor="build-endDate">
                <Input
                  id="build-endDate"
                  name="endDate"
                  type="date"
                  defaultValue={toDateInput(buildDetail.endDate)}
                />
              </Field>
              <Field
                label="Maximum testers"
                htmlFor="build-maxTesters"
                hint="Leave blank for no cap."
              >
                <Input
                  id="build-maxTesters"
                  name="maxTesters"
                  type="number"
                  min={1}
                  max={10000}
                  defaultValue={buildDetail.maxTesters ?? ''}
                />
              </Field>
              <Field label="Application / website URL" htmlFor="build-appUrl">
                <Input
                  id="build-appUrl"
                  name="appUrl"
                  type="url"
                  maxLength={2000}
                  defaultValue={buildDetail.appUrl ?? ''}
                />
              </Field>
            </div>
            <div style={fieldGridStyle}>
              <Field
                label="Target countries"
                htmlFor="build-targetCountries"
                hint={'Search and add. Leave empty for any country.'}
              >
                <MultiSelect
                  id="build-targetCountries"
                  name="targetCountries"
                  options={countries}
                  defaultValue={buildDetail.targetCountries}
                  max={40}
                />
              </Field>
              <Field
                label="Target languages"
                htmlFor="build-targetLanguages"
                hint={'Search and add. Leave empty for any language.'}
              >
                <MultiSelect
                  id="build-targetLanguages"
                  name="targetLanguages"
                  options={targets.languages}
                  defaultValue={buildDetail.targetLanguages}
                  max={40}
                />
              </Field>
              <Field
                label="Target devices"
                htmlFor="build-targetDevices"
                hint={catalogHint(targets.available, 'device')}
              >
                <MultiSelect
                  id="build-targetDevices"
                  name="targetDevices"
                  options={targets.devices}
                  defaultValue={buildDetail.targetDevices}
                  max={40}
                />
              </Field>
              <Field
                label="Target browsers"
                htmlFor="build-targetBrowsers"
                hint={catalogHint(targets.available, 'browser')}
              >
                <MultiSelect
                  id="build-targetBrowsers"
                  name="targetBrowsers"
                  options={targets.browsers}
                  defaultValue={buildDetail.targetBrowsers}
                  max={40}
                />
              </Field>
              <Field
                label="Target operating systems"
                htmlFor="build-targetOperatingSystems"
                hint={catalogHint(targets.available, 'operating system')}
              >
                <MultiSelect
                  id="build-targetOperatingSystems"
                  name="targetOperatingSystems"
                  options={targets.operatingSystems}
                  defaultValue={buildDetail.targetOperatingSystems}
                  max={40}
                />
              </Field>
            </div>
            <Field label="Features / scope" htmlFor="build-description">
              <Textarea
                id="build-description"
                name="description"
                rows={3}
                defaultValue={buildDetail.description ?? ''}
              />
            </Field>
            <Field label="Testing instructions" htmlFor="build-instructions">
              <Textarea
                id="build-instructions"
                name="instructions"
                rows={6}
                defaultValue={buildDetail.instructions ?? ''}
              />
            </Field>
            <Field label="Special requirements" htmlFor="build-specialRequirements">
              <Textarea
                id="build-specialRequirements"
                name="specialRequirements"
                rows={3}
                defaultValue={buildDetail.specialRequirements ?? ''}
              />
            </Field>
            <Field label="Release notes" htmlFor="build-releaseNotes">
              <Textarea
                id="build-releaseNotes"
                name="releaseNotes"
                rows={3}
                defaultValue={buildDetail.releaseNotes ?? ''}
              />
            </Field>
            <BuildBugVisibilityField
              id="build-testersCanSeeOtherBugs"
              value={buildDetail.testersCanSeeOtherBugs}
            />
            <div>
              <SubmitButton variant="primary" pendingLabel="Saving…">
                Save build details
              </SubmitButton>
            </div>
          </TrackedForm>
        </Modal>
      ) : null}

      {section === 'materials' ? (
        <>
          <Panel
            title="Materials"
            description="Builds, credentials and reference documents an accepted tester can open."
          >
            {!capabilities.canReadBrief ? (
              <Muted>The brief and its materials are not visible to you on this project.</Muted>
            ) : project.materials.length === 0 ? (
              <Muted>No material is attached yet.</Muted>
            ) : (
              <ul style={listResetStyle}>
                {project.materials.map((material) => (
                  <li key={material.id} style={rowStyle}>
                    <div
                      style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-2)' }}
                    >
                      <span style={{ fontSize: 'var(--type-body-sm-size)' }}>{material.title}</span>
                      {material.description ? <Caption>{material.description}</Caption> : null}
                      <MaterialTarget material={material} />
                      <Caption>Added {formatDate(material.createdAt)}</Caption>
                    </div>
                    {capabilities.canManageMaterials ? (
                      <form action={removeMaterial}>
                        <input type="hidden" name="id" value={project.id} />
                        <input type="hidden" name="materialId" value={material.id} />
                        <input type="hidden" name="buildId" value={activeBuildId} />
                        <ConfirmSubmit iconLeft="x" question={`Remove ${material.title}?`}>
                          Remove
                        </ConfirmSubmit>
                      </form>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </Panel>

          {capabilities.canManageMaterials ? (
            <Panel
              title="Attach a material"
              description="Give it a title, then either upload a document or paste a link."
            >
              <form action={addMaterial} style={stackStyle}>
                <input type="hidden" name="id" value={project.id} />
                <input type="hidden" name="buildId" value={activeBuildId} />
                <div style={fieldGridStyle}>
                  <Field label="Title" htmlFor="material-title" required>
                    <Input
                      id="material-title"
                      name="title"
                      required
                      maxLength={200}
                      placeholder="Android build 4.2.1"
                    />
                  </Field>
                  <Field label="Link" htmlFor="material-url" hint="A full https:// URL.">
                    <Input
                      id="material-url"
                      name="url"
                      type="url"
                      maxLength={2000}
                      placeholder="https://builds.example.com/4.2.1.apk"
                    />
                  </Field>
                  {/*
                    This was a text box asking for a raw `fileId` — an internal
                    cuid a person has no way to know. Anything typed into it
                    failed the API's `z.string().cuid()` with a 422, which the
                    action then threw as a crash screen. Uploading the document
                    here means the id is always one the uploads endpoint just
                    minted, so that whole failure mode is gone.
                  */}
                  <Field
                    label="Document"
                    htmlFor="material-file"
                    hint="Optional. Upload the file itself, or use a link instead."
                  >
                    <InlineFileUpload
                      name="fileId"
                      endpoint="/app/customer/upload"
                      scope="test-document"
                      accept=".pdf,.doc,.docx,.xls,.xlsx,.txt,.csv"
                      label="Upload a document"
                    />
                  </Field>
                </div>
                <Field
                  label="Description"
                  htmlFor="material-description"
                  hint="What it is and what to do with it."
                >
                  <Textarea
                    id="material-description"
                    name="description"
                    rows={3}
                    maxLength={2000}
                  />
                </Field>
                <div>
                  <SubmitButton variant="secondary" iconLeft="plus" pendingLabel="Attaching…">
                    Attach material
                  </SubmitButton>
                </div>
              </form>
            </Panel>
          ) : null}
        </>
      ) : null}

      {section === 'features' ? (
        <Panel
          title="Features"
          description={
            canEditScope
              ? 'The tags a bug can be filed against. Delete one and any bug already carrying it just loses the tag — the report stays.'
              : 'The tags a bug can be filed against.'
          }
        >
          {!features ? (
            <Muted>Features could not be read.</Muted>
          ) : features.length === 0 ? (
            <Muted>No features listed yet.</Muted>
          ) : (
            <ul style={listResetStyle}>
              {features.map((feature) => (
                <li key={feature.id} style={rowStyle}>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-1)' }}>
                    <span style={{ fontSize: 'var(--type-body-sm-size)' }}>{feature.name}</span>
                    <Caption>
                      {feature._count.bugs} bug{feature._count.bugs === 1 ? '' : 's'}
                    </Caption>
                  </div>
                  {canEditScope ? (
                    <form action={removeFeature}>
                      <input type="hidden" name="id" value={project.id} />
                      <input type="hidden" name="featureId" value={feature.id} />
                      <ConfirmSubmit
                        iconLeft="x"
                        question={`Remove ${feature.name}?${
                          feature._count.bugs > 0
                            ? ` ${feature._count.bugs} bug${feature._count.bugs === 1 ? '' : 's'} will be left without a feature.`
                            : ''
                        }`}
                      >
                        Remove
                      </ConfirmSubmit>
                    </form>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          {lockedNote ? <div style={{ marginTop: 'var(--space-5)' }}>{lockedNote}</div> : null}
          {canEditScope ? (
            <form
              action={addFeature}
              style={{ display: 'flex', gap: 'var(--space-3)', marginTop: 'var(--space-5)' }}
            >
              <input type="hidden" name="id" value={project.id} />
              <input type="hidden" name="buildId" value={activeBuildId} />
              <Input name="name" required maxLength={120} placeholder="Checkout" />
              <SubmitButton variant="secondary" iconLeft="plus" pendingLabel="Adding…">
                Add feature
              </SubmitButton>
            </form>
          ) : null}
        </Panel>
      ) : null}

      {section === 'bugs' ? (
        <Panel
          title="Bugs"
          description={
            !bugs || 'error' in bugs
              ? 'Reports on this project.'
              : `${bugs.meta.total} report${bugs.meta.total === 1 ? '' : 's'} on ${
                  bugsScopedToBuild ? (activeBuild?.name ?? 'this build') : 'this project'
                }.`
          }
          actions={
            project.builds.length > 1 ? (
              <div style={{ display: 'flex', gap: 'var(--space-2)' }}>
                <Button
                  href={bugScopeHref('project')}
                  variant={bugsScopedToBuild ? 'ghost' : 'secondary'}
                  size="sm"
                >
                  All builds
                </Button>
                <Button
                  href={bugScopeHref('build')}
                  variant={bugsScopedToBuild ? 'secondary' : 'ghost'}
                  size="sm"
                >
                  This build
                </Button>
              </div>
            ) : null
          }
          flush
        >
          <div style={{ padding: 'var(--space-4) var(--space-6)' }}>
            <ProjectBugFilters
              action={`/app/customer/projects/${id}`}
              hidden={{
                section: 'bugs',
                buildId: resolvedSearchParams.buildId,
                bugScope: bugsScopedToBuild ? 'build' : undefined,
              }}
              clearHref={bugQueryString({ ...NO_BUG_FILTERS })}
              values={bugFilters}
            />
          </div>
          {!bugs || 'error' in bugs ? (
            <div style={{ padding: 'var(--space-6)' }}>
              <Muted>The bugs service is unreachable. Refresh in a moment.</Muted>
            </div>
          ) : (
            <Table
              ariaLabel="Bugs on this project"
              columns={bugColumns}
              rows={bugs.items}
              rowKey={(row) => row.id}
              rowHref={(row) => bugHref(`/app/customer/bugs/${row.id}`, bugPageHref(bugPage))}
              style={bareTableStyle}
              emptyState={
                <div style={{ padding: 'var(--space-6)' }}>
                  <Muted>
                    {projectBugsFiltered(bugFilters)
                      ? 'No bug matches these filters.'
                      : 'No defect has been logged against this project yet.'}
                  </Muted>
                </div>
              }
            />
          )}
        </Panel>
      ) : null}
      {section === 'bugs' && bugs && !('error' in bugs) ? (
        <Pagination
          page={bugs.meta.page}
          totalPages={Math.max(1, bugs.meta.totalPages)}
          total={bugs.meta.total}
          limit={bugs.meta.limit}
          hrefFor={bugPageHref}
        />
      ) : null}

      {/* ── Testers on this build ─────────────────────────────────────────
          Read-only by design. `project.assign_testers` does not include
          `project:customer` — the API reports `canAssignTesters: false` — so
          the crowd is allocated by the platform, not the client. Rendering
          assignment controls here would be a button that 403s.

          Tester email addresses are not shown because the API no longer sends
          them to a customer at all: a client needs to know who is on the
          build, not how to contact them off-platform. */}
      {section === 'testers' ? (
        <Panel
          title="Testers"
          description={`Who is working on ${activeBuild?.name ?? 'this build'}.`}
          flush
        >
          {project.assignments.length === 0 ? (
            <div style={{ padding: 'var(--space-6)' }}>
              <EmptyState
                icon="users"
                title="No testers on this build yet"
                description="Once the platform assigns testers to this build they appear here with their standing."
              />
            </div>
          ) : (
            /*
             * Rows link to the tester's profile, but only when there is a
             * profile to link to. `testerProfile` is nullable, and the
             * profile route resolves a testerProfile id — linking with the
             * user id instead would 404 on every row.
             */
            <Table
              columns={testerColumns}
              rows={[...project.assignments]}
              rowKey={(row) => row.tester.id}
              rowHref={(row) =>
                row.tester.testerProfile
                  ? `/app/customer/crowdtesters/${row.tester.testerProfile.id}`
                  : ''
              }
            />
          )}
        </Panel>
      ) : null}

      {/* ── Announcements ────────────────────────────────────────────────
          Read-only: posting one needs the `announcement.write` permission,
          which is admin-side. Notices to the crowd go out through the
          platform, so there is no compose form here — see the note in the
          page docblock. */}
      {section === 'testing' && openTestCase ? (
        <Panel
          title={openTestCase.title}
          description={[
            openTestCase.feature,
            `${openTestCase._count.reports} report${openTestCase._count.reports === 1 ? '' : 's'}`,
          ]
            .filter(Boolean)
            .join(' · ')}
          actions={
            <Button
              href={casePageHref(detailPath, activeBuildId, casePage)}
              variant="secondary"
              size="sm"
              iconLeft="arrow-left"
            >
              Back
            </Button>
          }
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-6)' }}>
            <DescriptionList
              items={[
                { label: 'What it checks', value: openTestCase.description || '—' },
                { label: 'Steps', value: openTestCase.steps || '—' },
                { label: 'Expected result', value: openTestCase.expectedResult || '—' },
              ]}
            />

            {openTestCase.reports.length === 0 ? (
              <Muted>Nobody has run this check yet.</Muted>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
                {openTestCase.reports.map((report) => (
                  <div
                    key={report.id}
                    style={{
                      border: '1px solid var(--border-subtle)',
                      borderRadius: 'var(--radius-card)',
                      padding: 'var(--space-4)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 'var(--space-3)',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 'var(--space-3)',
                        flexWrap: 'wrap',
                      }}
                    >
                      <StatusBadge status={report.result} />
                      <span style={{ color: 'var(--text-secondary)' }}>
                        {personName(report.tester)} · {formatDateTime(report.createdAt)}
                      </span>
                    </div>

                    {report.notes ? <Prose>{report.notes}</Prose> : null}

                    <DescriptionList
                      items={[
                        { label: 'Devices', value: report.devices?.trim() ? report.devices : '—' },
                        {
                          label: 'Browsers',
                          value: report.browsers?.trim() ? report.browsers : '—',
                        },
                        {
                          label: 'Bug raised',
                          /*
                            `trep_defect_id` in the old platform, and the whole
                            point of the workflow: a bug here is the OUTCOME of
                            running this check, not a free-floating report.
                            Linked so the reader can go straight to it.
                          */
                          value: report.linkedBug ? (
                            <Link
                              href={`/app/customer/projects/${project.id}?section=bugs&buildId=${activeBuildId}`}
                              style={{
                                color: 'var(--text-brand)',
                                textDecoration: 'underline',
                              }}
                            >
                              {report.linkedBug.reference} · {report.linkedBug.title}
                            </Link>
                          ) : (
                            '—'
                          ),
                        },
                      ]}
                    />
                  </div>
                ))}
              </div>
            )}
          </div>
        </Panel>
      ) : null}

      {section === 'testing' ? (
        <Panel
          title="Progress"
          description={`Approved results on ${activeBuild?.name ?? 'this build'}. An execution counts once the Crowd4Test team has reviewed it.`}
        >
          {buildSummaryData === null ? (
            <p style={{ margin: 0, color: 'var(--text-secondary)' }}>
              Progress could not be loaded. Refresh in a moment.
            </p>
          ) : (
            <DescriptionList
              items={[
                { label: 'Test cases', value: String(buildSummaryData.testCaseCount) },
                {
                  label: 'Completed',
                  value:
                    buildSummaryData.testCaseCompletion === null
                      ? '—'
                      : `${buildSummaryData.testCaseCompletion}%`,
                },
                { label: 'Passed', value: String(buildSummaryData.testReportsByResult.PASS ?? 0) },
                { label: 'Failed', value: String(buildSummaryData.testReportsByResult.FAIL ?? 0) },
                {
                  label: 'Blocked',
                  value: String(buildSummaryData.testReportsByResult.BLOCKED ?? 0),
                },
                {
                  label: 'Awaiting review',
                  value: String(buildSummaryData.pendingReviewCount ?? 0),
                },
                {
                  label: 'Approved tester time',
                  value: formatMinutes(buildSummaryData.approvedMinutes ?? 0),
                },
              ]}
            />
          )}
        </Panel>
      ) : null}

      {section === 'testing' ? (
        <Panel
          title="Test reports"
          description={
            'error' in testCases
              ? 'Test cases could not be loaded.'
              : `What the scripted checks on ${activeBuild?.name ?? 'this build'} have returned. A test case is a check the team wrote; a bug is a defect one of them turned up.`
          }
        >
          {'error' in testCases ? (
            <p style={{ margin: 0, color: 'var(--text-secondary)' }}>
              Test cases could not be loaded. Refresh in a moment.
            </p>
          ) : testCases.items.length === 0 ? (
            <EmptyState
              icon="test-tube-diagonal"
              title="No test cases yet"
              description="Scripted checks written for this build appear here, with what each one returned."
            />
          ) : (
            <Table
              ariaLabel="Test reports"
              columns={testCaseColumns}
              rows={testCases.items}
              rowKey={(row) => row.id}
            />
          )}
          {'error' in testCases || testCases.meta.totalPages <= 1 ? null : (
            <Pagination
              page={testCases.meta.page}
              totalPages={testCases.meta.totalPages}
              total={testCases.meta.total}
              limit={testCases.meta.limit}
              hrefFor={(target) => casePageHref(detailPath, activeBuildId, target)}
            />
          )}
        </Panel>
      ) : null}

      {section === 'triage' ? (
        <ProjectTriage portal="customer" projectId={project.id} params={resolvedSearchParams} />
      ) : null}

      {section === 'announcements' ? (
        <>
          {openAnnouncement ? (
            <>
              <MarkReadOnView
                notificationId={reads.notificationIdFor.get(openAnnouncement.id) ?? null}
              />
              <Panel
                title={openAnnouncement.title}
                description={[
                  openAnnouncement.author ? personName(openAnnouncement.author) : 'Crowd4Test',
                  openAnnouncement.buildId
                    ? (openAnnouncement.build?.name ?? 'This build')
                    : openAnnouncement.projectId
                      ? 'This project'
                      : 'Platform-wide',
                  formatDateTime(openAnnouncement.publishedAt),
                ]
                  .filter(Boolean)
                  .join(' · ')}
                actions={
                  <Button
                    href={`${detailPath}?section=announcements&buildId=${activeBuildId}`}
                    variant="secondary"
                    size="sm"
                    iconLeft="arrow-left"
                  >
                    Back
                  </Button>
                }
              >
                <Prose>{openAnnouncement.body}</Prose>
              </Panel>
            </>
          ) : null}

          <Panel
            title="Announcements"
            description="Notices posted to the testers on this project."
            flush={announcementItems.length > 0}
          >
            {announcements === null ? (
              <p style={{ margin: 0, color: 'var(--text-secondary)' }}>
                Announcements could not be loaded. Refresh in a moment.
              </p>
            ) : announcementItems.length === 0 ? (
              <EmptyState
                icon="message-square"
                title="Nothing posted yet"
                description="Announcements for this project and build will appear here. Ask your Crowd4Test contact to post one."
              />
            ) : (
              <InboxList items={announcementItems} />
            )}
          </Panel>
        </>
      ) : null}

      {/* ── Build settings: the client's own bug form (§36-38) ─────────── */}
      {section === 'settings' ? (
        <>
          <Panel
            title="Extra bug questions"
            description={`Ask testers on ${activeBuild?.name ?? 'this build'} for more than the standard bug form collects.`}
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-5)' }}>
              <DescriptionList
                items={[
                  {
                    label: 'Currently',
                    value: !buildDetail ? (
                      '—'
                    ) : buildDetail.bugCustomizationEnabled ? (
                      <Badge tone="success" uppercase={false}>
                        On
                      </Badge>
                    ) : (
                      <Badge tone="neutral" uppercase={false}>
                        Off
                      </Badge>
                    ),
                  },
                  {
                    label: 'Fields configured',
                    value: customFields === null ? '—' : String(customFields.length),
                  },
                ]}
              />

              <p
                style={{
                  margin: 0,
                  color: 'var(--text-secondary)',
                  fontSize: 'var(--type-body-sm-size)',
                  maxWidth: '70ch',
                }}
              >
                Turning this off hides the extra questions from the tester form without deleting
                them, or the answers already given.
              </p>

              {lockedNote}

              {/* Not offered when the build could not be read: on or off is unknown. */}
              {canEditScope && buildDetail ? (
                <form
                  action={setBugCustomization}
                  style={{ display: 'flex', gap: 'var(--space-3)', flexWrap: 'wrap' }}
                >
                  <input type="hidden" name="id" value={project.id} />
                  <input type="hidden" name="buildId" value={activeBuildId} />
                  <input
                    type="hidden"
                    name="enabled"
                    value={buildDetail?.bugCustomizationEnabled ? 'no' : 'yes'}
                  />
                  <SubmitButton
                    variant={buildDetail?.bugCustomizationEnabled ? 'secondary' : 'primary'}
                    pendingLabel="Saving…"
                  >
                    {buildDetail?.bugCustomizationEnabled
                      ? 'Turn the extra questions off'
                      : 'Turn the extra questions on'}
                  </SubmitButton>
                </form>
              ) : null}
            </div>
          </Panel>

          <Panel title="Fields" description="Shown on the bug form in this order." flush>
            {customFields === null ? (
              <div style={{ padding: 'var(--space-6)' }}>
                <p style={{ margin: 0, color: 'var(--text-secondary)' }}>
                  These could not be loaded. Refresh in a moment.
                </p>
              </div>
            ) : customFields.length === 0 ? (
              <div style={{ padding: 'var(--space-6)' }}>
                <EmptyState
                  icon="layout-grid"
                  title="No extra fields yet"
                  description={
                    canEditScope
                      ? 'Add one below and it appears on the bug form for this build.'
                      : 'Testers see only the standard bug form on this build.'
                  }
                />
              </div>
            ) : (
              <Table
                columns={customFieldColumns}
                rows={[...customFields]}
                rowKey={(row) => row.id}
              />
            )}
          </Panel>

          {canEditScope ? (
            <Panel title="Add a field" description="It appears on the bug form straight away.">
              <CustomFieldForm
                action={addBugCustomField}
                projectId={project.id}
                buildId={activeBuildId}
                section="settings"
              />
            </Panel>
          ) : null}
        </>
      ) : null}

      {capabilities.canUpdate ? (
        <Modal open={newBuildModalOpen} closedHref={closedHref} title="New build">
          <TrackedForm action={createBuild} style={stackStyle}>
            <input type="hidden" name="id" value={project.id} />
            <input type="hidden" name="section" value={section} />
            <Field
              label="Name"
              htmlFor="new-build-name"
              hint="For example: Build 1.2, or Release candidate 3."
            >
              <Input id="new-build-name" name="name" required maxLength={120} autoFocus />
            </Field>
            <div style={fieldGridStyle}>
              <Field label="Status" htmlFor="new-build-status">
                <Select
                  id="new-build-status"
                  name="status"
                  defaultValue="NEW"
                  options={BUILD_STATUSES.map((v) => ({ value: v, label: titleCase(v) }))}
                />
              </Field>
              <Field label="Test type" htmlFor="new-build-testType">
                <Select
                  id="new-build-testType"
                  name="testType"
                  defaultValue={buildDetail?.testType ?? ''}
                  options={TEST_TYPE_OPTIONS}
                />
              </Field>
              <Field label="Start date" htmlFor="new-build-startDate">
                <Input id="new-build-startDate" name="startDate" type="date" />
              </Field>
              <Field label="End date" htmlFor="new-build-endDate">
                <Input id="new-build-endDate" name="endDate" type="date" />
              </Field>
              <Field
                label="Maximum testers"
                htmlFor="new-build-maxTesters"
                hint="Leave blank for no cap."
              >
                <Input
                  id="new-build-maxTesters"
                  name="maxTesters"
                  type="number"
                  min={1}
                  max={10000}
                  defaultValue={buildDetail?.maxTesters ?? ''}
                />
              </Field>
              <Field label="Application / website URL" htmlFor="new-build-appUrl">
                <Input
                  id="new-build-appUrl"
                  name="appUrl"
                  type="url"
                  maxLength={2000}
                  defaultValue={buildDetail?.appUrl ?? ''}
                />
              </Field>
            </div>
            <div style={fieldGridStyle}>
              <Field
                label="Target countries"
                htmlFor="new-build-targetCountries"
                hint={'Search and add. Leave empty for any country.'}
              >
                <MultiSelect
                  id="new-build-targetCountries"
                  name="targetCountries"
                  options={countries}
                  defaultValue={buildDetail?.targetCountries ?? []}
                  max={40}
                />
              </Field>
              <Field
                label="Target languages"
                htmlFor="new-build-targetLanguages"
                hint={'Search and add. Leave empty for any language.'}
              >
                <MultiSelect
                  id="new-build-targetLanguages"
                  name="targetLanguages"
                  options={targets.languages}
                  defaultValue={buildDetail?.targetLanguages ?? []}
                  max={40}
                />
              </Field>
              <Field
                label="Target devices"
                htmlFor="new-build-targetDevices"
                hint={catalogHint(targets.available, 'device')}
              >
                <MultiSelect
                  id="new-build-targetDevices"
                  name="targetDevices"
                  options={targets.devices}
                  defaultValue={buildDetail?.targetDevices ?? []}
                  max={40}
                />
              </Field>
              <Field
                label="Target browsers"
                htmlFor="new-build-targetBrowsers"
                hint={catalogHint(targets.available, 'browser')}
              >
                <MultiSelect
                  id="new-build-targetBrowsers"
                  name="targetBrowsers"
                  options={targets.browsers}
                  defaultValue={buildDetail?.targetBrowsers ?? []}
                  max={40}
                />
              </Field>
              <Field
                label="Target operating systems"
                htmlFor="new-build-targetOperatingSystems"
                hint={catalogHint(targets.available, 'operating system')}
              >
                <MultiSelect
                  id="new-build-targetOperatingSystems"
                  name="targetOperatingSystems"
                  options={targets.operatingSystems}
                  defaultValue={buildDetail?.targetOperatingSystems ?? []}
                  max={40}
                />
              </Field>
            </div>
            <Field label="Features / scope" htmlFor="new-build-description">
              <Textarea
                id="new-build-description"
                name="description"
                rows={3}
                defaultValue={buildDetail?.description ?? ''}
              />
            </Field>
            <Field label="Testing instructions" htmlFor="new-build-instructions">
              <Textarea
                id="new-build-instructions"
                name="instructions"
                rows={6}
                defaultValue={buildDetail?.instructions ?? ''}
              />
            </Field>
            <Field label="Special requirements" htmlFor="new-build-specialRequirements">
              <Textarea
                id="new-build-specialRequirements"
                name="specialRequirements"
                rows={3}
                defaultValue={buildDetail?.specialRequirements ?? ''}
              />
            </Field>
            <Field label="Release notes" htmlFor="new-build-releaseNotes">
              <Textarea
                id="new-build-releaseNotes"
                name="releaseNotes"
                rows={3}
                defaultValue={buildDetail?.releaseNotes ?? ''}
              />
            </Field>
            {/* A new build starts on "Same as the project" (decision 17), not a copy of this build's choice. */}
            <BuildBugVisibilityField id="new-build-testersCanSeeOtherBugs" value={null} />
            <div>
              <SubmitButton variant="primary" pendingLabel="Creating…">
                Create build
              </SubmitButton>
            </div>
          </TrackedForm>
        </Modal>
      ) : null}

      {/* ── Rate a tester on this project ────────────────────────────────
          Opened by ?rate=<testerUserId> from the Testers table. `returnTo`
          brings the person back here rather than to the tester's profile,
          which is where the same action's other caller starts from. */}
      {ratingTarget ? (
        <Modal
          open
          closedHref={`${detailPath}?section=testers&buildId=${activeBuildId}`}
          title={`Rate ${personName(ratingTarget.tester)}`}
        >
          <form action={rateTesterAction} style={stackStyle}>
            <input type="hidden" name="subjectUserId" value={ratingTarget.tester.id} />
            <input
              type="hidden"
              name="testerProfileId"
              value={ratingTarget.tester.testerProfile?.id ?? ''}
            />
            <input type="hidden" name="projectId" value={project.id} />
            <input
              type="hidden"
              name="returnTo"
              value={`${detailPath}?section=testers&buildId=${activeBuildId}`}
            />

            <p style={{ margin: 0, color: 'var(--text-secondary)' }}>
              For their work on {project.reference} · {project.title}.
            </p>

            <Field label="Score" htmlFor="rating-score" required hint="1 is poor, 5 is excellent.">
              <Select
                id="rating-score"
                name="score"
                required
                defaultValue="5"
                options={[5, 4, 3, 2, 1].map((n) => ({
                  value: String(n),
                  label: `${n} — ${RATING_SCORE_LABEL[n]}`,
                }))}
              />
            </Field>
            <Field
              label="Comment"
              htmlFor="rating-comment"
              hint="Optional. Shared with the tester."
            >
              <Textarea id="rating-comment" name="comment" rows={4} maxLength={2000} />
            </Field>
            <div>
              <SubmitButton variant="primary" pendingLabel="Saving…">
                Submit rating
              </SubmitButton>
            </div>
          </form>
        </Modal>
      ) : null}

      {badgeTarget ? (
        <Modal
          open
          closedHref={`${detailPath}?section=testers&buildId=${activeBuildId}`}
          title={`Award a badge to ${personName(badgeTarget.tester)}`}
        >
          <form action={awardBadgeAction} style={stackStyle}>
            <input type="hidden" name="testerUserId" value={badgeTarget.tester.id} />
            <input
              type="hidden"
              name="testerProfileId"
              value={badgeTarget.tester.testerProfile?.id ?? ''}
            />
            <input type="hidden" name="projectId" value={project.id} />
            <input
              type="hidden"
              name="returnTo"
              value={`${detailPath}?section=testers&buildId=${activeBuildId}`}
            />

            <p style={{ margin: 0, color: 'var(--text-secondary)' }}>
              For their work on {project.reference} · {project.title}. Badges show on the
              tester&apos;s own dashboard and profile.
            </p>

            {badgeCatalogue && badgeCatalogue.length > 0 ? (
              <Field label="Badge" htmlFor="badge-id" required>
                <Select
                  id="badge-id"
                  name="badgeId"
                  required
                  placeholder="Choose a badge"
                  options={badgeCatalogue.map((badge) => ({
                    value: badge.id,
                    label: badge.description ? `${badge.name} — ${badge.description}` : badge.name,
                  }))}
                />
              </Field>
            ) : (
              <p style={{ margin: 0, color: 'var(--text-muted)' }}>
                The badge catalogue is not reachable right now. Refresh in a moment.
              </p>
            )}

            <Field
              label="Note"
              htmlFor="badge-note"
              hint="Optional. Shared with the tester, so say what earned it."
            >
              <Textarea id="badge-note" name="note" rows={3} maxLength={1000} />
            </Field>

            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <SubmitButton
                variant="primary"
                pendingLabel="Awarding…"
                disabled={!badgeCatalogue || badgeCatalogue.length === 0}
              >
                Award badge
              </SubmitButton>
            </div>
          </form>
        </Modal>
      ) : null}

      {canEditBuild ? (
        <Modal open={edit === 'rename-build'} closedHref={closedHref} title="Rename build">
          <form action={renameBuild} style={stackStyle}>
            <input type="hidden" name="id" value={project.id} />
            <input type="hidden" name="buildId" value={activeBuildId} />
            <input type="hidden" name="section" value={section} />
            <Field label="Name" htmlFor="rename-build-name">
              <Input
                id="rename-build-name"
                name="name"
                required
                maxLength={120}
                // The rejected name, when one comes back — retyping it only
                // to be told again why it was refused helps nobody.
                defaultValue={resolvedSearchParams.name ?? activeBuild?.name}
                autoFocus
              />
            </Field>
            <div>
              <SubmitButton variant="primary" pendingLabel="Saving…">
                Save name
              </SubmitButton>
            </div>
          </form>
        </Modal>
      ) : null}
    </DetailShell>
  )
}

const stackStyle = { display: 'flex', flexDirection: 'column' as const, gap: 'var(--space-5)' }
const fieldGridStyle = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))',
  gap: 'var(--space-5)',
}
const listResetStyle = {
  listStyle: 'none',
  margin: 0,
  padding: 0,
  display: 'flex',
  flexDirection: 'column' as const,
}
const rowStyle = {
  display: 'flex',
  alignItems: 'flex-start',
  justifyContent: 'space-between',
  gap: 'var(--space-5)',
  paddingBlock: 'var(--space-4)',
  borderBottom: '1px solid var(--border-subtle)',
}
const bareTableStyle = { border: 'none', borderRadius: 0, background: 'transparent' }

function Muted({ children }: { children: ReactNode }) {
  return (
    <p
      className="c4t-body-sm"
      style={{ margin: 0, color: 'var(--text-secondary)', maxWidth: '75ch' }}
    >
      {children}
    </p>
  )
}
function Caption({ children }: { children: ReactNode }) {
  return (
    <span style={{ fontSize: 'var(--type-caption-size)', color: 'var(--text-muted)' }}>
      {children}
    </span>
  )
}
function Mono({ children }: { children: ReactNode }) {
  return <span style={{ fontFamily: 'var(--font-mono)' }}>{children}</span>
}
function Prose({ children }: { children: ReactNode }) {
  return (
    <span style={{ display: 'block', whiteSpace: 'pre-wrap', maxWidth: '75ch' }}>{children}</span>
  )
}
function TokenList({ values, uppercase = true }: { values: string[]; uppercase?: boolean }) {
  if (values.length === 0) return <span style={{ color: 'var(--text-muted)' }}>—</span>
  return (
    <span style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--space-2)' }}>
      {values.map((value) => (
        <Badge key={value} tone="neutral" uppercase={uppercase}>
          {value}
        </Badge>
      ))}
    </span>
  )
}
function ProgressBar({ percent }: { percent: number }) {
  const clamped = Math.max(0, Math.min(100, percent))
  return (
    <span
      style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-3)' }}
      role="img"
      aria-label={`${clamped}% complete`}
    >
      <span
        aria-hidden="true"
        style={{
          flex: 1,
          height: 'var(--space-3)',
          borderRadius: 'var(--radius-full)',
          background: 'var(--surface-sunken)',
          border: '1px solid var(--border-subtle)',
          overflow: 'hidden',
        }}
      >
        <span
          style={{
            display: 'block',
            height: '100%',
            width: `${clamped}%`,
            background: 'var(--accent-base)',
          }}
        />
      </span>
      <span
        style={{
          fontVariantNumeric: 'tabular-nums',
          fontSize: 'var(--type-body-sm-size)',
          color: 'var(--text-secondary)',
        }}
      >
        {clamped}%
      </span>
    </span>
  )
}
function MaterialTarget({ material }: { material: ProjectMaterial }) {
  if (material.file) {
    /*{ A link, not a caption. This used to print the file's name, type and
       size as plain text and nothing else, so a document could be attached
       and listed but never opened — the tester's page beside it always
       linked. `DownloadLink` says "no longer available" itself when the bytes
       are gone, so only a file that is really there gets a size line. }*/
    return (
      <span style={{ display: 'inline-flex', flexDirection: 'column', gap: 'var(--space-1)' }}>
        <DownloadLink
          fileId={material.file.id}
          name={material.file.originalName}
          basePath="/app/customer/download"
          available={material.file.isComplete}
        />
        {material.file.isComplete ? (
          <Caption>
            {material.file.mimeType} · {formatBytes(material.file.sizeBytes)}
          </Caption>
        ) : null}
      </span>
    )
  }
  if (material.url) {
    return (
      <a
        href={material.url}
        rel="noreferrer noopener"
        target="_blank"
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 'var(--space-2)',
          color: 'var(--text-brand)',
          fontSize: 'var(--type-body-sm-size)',
          textDecoration: 'underline',
          textUnderlineOffset: 3,
          wordBreak: 'break-all',
        }}
      >
        <Icon name="share-2" size={16} />
        {material.url}
      </a>
    )
  }
  return <Caption>No link or file recorded.</Caption>
}
function toDateInput(iso: string | null): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return date.toISOString().slice(0, 10)
}
function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  const units = ['B', 'kB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`
}
