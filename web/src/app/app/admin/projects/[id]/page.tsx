import type { ReactNode } from 'react'
import Link from 'next/link'
import { notFound } from 'next/navigation'
import { Avatar } from '@/components/admin/Avatar'
import { DetailShell } from '@/components/admin/DetailShell'
import { Modal } from '@/components/admin/Modal'
import { LiveGetForm, LiveFormStatus } from '@/components/admin/LiveGetForm'
import { ConfirmSubmit } from '@/components/admin/ConfirmSubmit'
import { AssignmentBulkUpdate } from '@/components/admin/assign/AssignmentBulkUpdate'
import { Panel } from '@/components/admin/Panel'
import {
  ProjectBugAnalytics,
  type ProjectBugAnalyticsData,
} from '@/components/bug-tracker/ProjectBugAnalytics'
import { DownloadLink } from '@/components/admin/DownloadLink'
import { SectionTabs, resolveSection } from '@/components/admin/SectionTabs'
import {
  ProjectTriage,
  TRIAGE_TAB,
  seesProjectTriage,
} from '@/components/triage/workspace/ProjectTriage'
import { loadAiKeys, loadTriageState } from '@/components/triage/workspace/load'
import { AutoRefresh } from '@/components/triage/run/AutoRefresh'
import {
  BugTriageStatus,
  TriageAllButton,
  TriageKeyPanel,
  TriageBatchProgress,
} from '@/components/triage/run/TriageControls'
import { DescriptionList, type DescriptionItem } from '@/components/admin/DescriptionList'
import {
  StatusBadge,
  SeverityBadge,
  RoleBadge,
  statusTone,
  severityTone,
  bugTypeTone,
} from '@/components/admin/StatusBadge'
import { Table, type TableColumn } from '@/components/ds/admin/Table'
import { EmptyState } from '@/components/ds/admin/EmptyState'
import { Badge } from '@/components/ds/core/Badge'
import { Button } from '@/components/ds/core/Button'
import { SubmitButton } from '@/components/ds/core/SubmitButton'
import { Icon } from '@/components/ds/core/Icon'
import { Field } from '@/components/ds/forms/Field'
import { InlineFileUpload } from '@/components/admin/InlineFileUpload'
import { Input } from '@/components/ds/forms/Input'
import { Select } from '@/components/ds/forms/Select'
import { Textarea } from '@/components/ds/forms/Textarea'
import { Checkbox } from '@/components/ds/forms/Checkbox'
import { TrackedForm } from '@/components/ds/forms/TrackedForm'
import { BuildBugVisibilityField } from '@/components/projects/BuildBugVisibilityField'
import { serverFetch, serverFetchOrNull } from '@/lib/api/server'
import { Pagination } from '@/components/ds/admin/Pagination'
import { parsePage, loadList } from '@/lib/admin/list'
import { requireRole, hasPermission } from '@/lib/auth/session'
import { rateTesterAction, awardBadgeAction } from '../../testers/[id]/actions'
import { ApiError } from '@/lib/api/types'
import { formatDate, personName, titleCase } from '@/lib/admin/format'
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
import { BuildSwitcher } from '@/components/projects/BuildSwitcher'
import {
  ASSIGNMENT_STATUSES,
  BUILD_STATUSES,
  PROJECT_PRIORITIES,
  allowedTransitions,
  isProjectPriority,
  type BuildDetail,
  type BuildSummary,
  type ProjectAssignmentRow,
  type ProjectBugRow,
  type ProjectDetail,
  type ProjectMaterial,
  type ProjectReportSummary,
  type TestCaseRow,
  type ProjectRatingRow,
  type BadgeOption,
  testersToAssign,
} from './constants'
import { CASE_PAGE_SIZE, casePageHref, type ScenarioRow } from '@/lib/testing/workflow'
import { BarChart } from '@/components/admin/charts/BarChart'
import { DonutChart } from '@/components/admin/charts/DonutChart'
import {
  addFeature,
  addMaterial,
  archiveProject,
  changeProjectStatus,
  createBuild,
  createTestCase,
  createScenario,
  deleteScenario,
  setApplicationsOpen,
  assignTestCase,
  removeFeature,
  removeMaterial,
  renameBuild,
  updateBuild,
  updateAssignment,
  updateAssignments,
  updateProjectBrief,
  updateProjectDelivery,
} from './actions'
import { MultiSelect } from '@/components/admin/MultiSelect'
import { TEST_TYPE_OPTIONS } from '@/lib/testing/test-types'
import { loadTargetOptions, catalogHint } from '@/lib/catalog/target-options'
import { countryOptions } from '@/lib/geo/source'

/**
 * `/app/admin/projects/[id]` — the project workbench (§2.2 Project Management).
 *
 * Every panel is one form and one API call, so a failed save only ever loses the
 * fields in that panel. The split between the wide column and the aside is by
 * volume, not importance: the status control is the most consequential thing on
 * the page and still sits in the aside, because it is one select.
 *
 * There is no client JavaScript here. Each form is a plain
 * `<form action={serverAction}>` with a hidden id, which means the page works
 * before hydration and needs no error-boundary-shaped client state.
 */

/** Bugs shown inline. The full set lives on the bugs list. */
/*
  A page of bugs, not a teaser. This was 10 with no pager, so a build with 156
  defects showed ten of them and no way to reach the rest — the dashboard said
  156 and the tab showed 10, which reads as data loss rather than as a preview.
*/
const BUGS_PER_PAGE = 25

/**
 * Sub-navigation for the record. The page carried fifteen panels in one
 * column — everything below "Edit the brief" was several screens of scrolling
 * away, and the page rendered all of it on every visit regardless of what the
 * reader came for.
 *
 * The aside (status, progress, at-a-glance, managers) deliberately stays
 * outside these sections: it is the record's context, and it is as relevant
 * while reading bugs as while editing the brief.
 */
const SECTIONS = [
  { value: 'dashboard', label: 'Dashboard', icon: 'line-chart' },
  { value: 'build', label: 'Build details', icon: 'clock' },
  { value: 'testers', label: 'Testers', icon: 'users' },
  { value: 'materials', label: 'Materials', icon: 'book-open' },
  { value: 'features', label: 'Features', icon: 'layout-grid' },
  { value: 'testing', label: 'Test reports', icon: 'test-tube-diagonal' },
  { value: 'bugs', label: 'Bugs', icon: 'clipboard-check' },
  TRIAGE_TAB,
  { value: 'settings', label: 'Settings', icon: 'shield-alert' },
] as const

export default async function ProjectDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams: Promise<{
    section?: string
    edit?: string
    buildId?: string
    /** Page of the Bugs tab. Named so it cannot collide with another list. */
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
    error?: string
    name?: string
    rate?: string
    /** Tester id whose "award a badge" modal is open. */
    award?: string
    notice?: string
    detail?: string
    testerSearch?: string
    /** Narrow the roster panel itself — distinct from `testerSearch`, which searches the invite pool. */
    rosterSearch?: string
    rosterStatus?: string
    /** Bulk-update outcome counters — see `updateAssignments`. */
    count?: string
    failed?: string
    /** The Bug triage tab's own filters and page. */
    search?: string
    status?: string
    severity?: string
    priority?: string
    sort?: string
    order?: string
    page?: string
    triageError?: string
  }>
}) {
  const user = await requireRole(['ADMIN', 'SUB_ADMIN'])
  const { id } = await params
  const resolvedSearchParams = await searchParams
  const testerSearch = resolvedSearchParams.testerSearch?.trim() ?? ''
  const edit = resolvedSearchParams.edit
  const buildId = resolvedSearchParams.buildId

  let project: ProjectDetail | null = null
  let loadError: 'forbidden' | 'unknown' | null = null

  try {
    // `serverFetch` unwraps the `{ data }` envelope — this IS the project.
    // Omitting `buildId` (the common case) resolves server-side to the
    // project's default build — see `resolveBuildId` in projects.service.ts.
    project = await serverFetch<ProjectDetail>(`projects/${id}`, { query: { buildId } })
  } catch (err) {
    // The API returns 404 rather than 403 when a project is out of scope, so a
    // genuine 404 and "not yours" are the same page by design.
    if (err instanceof ApiError && err.status === 404) notFound()
    if (err instanceof ApiError && err.status === 403) loadError = 'forbidden'
    else loadError = 'unknown'
  }

  if (loadError !== null || project === null) {
    return (
      <DetailShell
        crumbs={[
          { label: 'Projects', href: '/app/admin/projects' },
          { label: loadError === 'forbidden' ? 'Restricted' : 'Unavailable' },
        ]}
        eyebrow="Delivery"
        title={loadError === 'forbidden' ? 'Restricted' : 'Unavailable'}
      >
        {loadError === 'forbidden' ? (
          <EmptyState
            icon="lock"
            title="You don't have access to this project"
            description="Ask an administrator to grant you the project.read permission."
            action={
              <Button variant="secondary" href="/app/admin/projects">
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
              <Button variant="secondary" href="/app/admin/projects">
                Back to projects
              </Button>
            }
          />
        )}
      </DetailShell>
    )
  }

  const canDelete = hasPermission(user, 'project.delete')
  // Gates the per-assignment payout shortcut — writing money is its own grant.
  const canWriteTransactions = hasPermission(user, 'transaction.write')
  const { capabilities } = project
  // The build every build-scoped tab below reads and writes against. The API
  // already resolved this (the requested `?buildId=`, or the project's
  // default build when none was given) — `project.materials`/`assignments`
  // arrived pre-filtered to it; `bugs`/`features` are separate fetches that
  // need to pass it along themselves.
  const activeBuildId = project.activeBuildId
  // The build "New build" copies its general details from — see §2 below.
  // Falls back to the active build if a project somehow has no build flagged
  // default (shouldn't happen; every project gets one on creation).

  // `buildDetail` decides which tabs even exist (exploratory builds hide the
  // Test reports tab, below), so it has to resolve before `section` can be
  // known — fetched alone, ahead of everything else that's actually scoped
  // to a section.
  const buildDetail = await serverFetchOrNull<BuildDetail>(
    `projects/${project.id}/builds/${activeBuildId}`,
  )

  /**
   * Test reports only make sense for scripted testing — exploratory testing
   * has no script to report against, just the bugs it turns up, which the
   * Bugs tab already covers. `testType` is free text (matches legacy seed
   * data like "Exploratory Testing"), so this is a contains check rather
   * than an exact match against a fixed value.
   */
  const isExploratory = (buildDetail?.testType ?? '').toLowerCase().includes('exploratory')
  const showsTriage = seesProjectTriage(
    user,
    project.managers.map((m) => m.manager.id),
  )
  const visibleSections = SECTIONS.filter(
    (s) =>
      !(isExploratory && s.value === 'testing') && (showsTriage || s.value !== TRIAGE_TAB.value),
  )
  const section = resolveSection(visibleSections, resolvedSearchParams.section)
  const bugPage = parsePage(resolvedSearchParams.bugPage)
  const casePage = parsePage(resolvedSearchParams.casePage)
  /*
    ── WHY THE BUGS TAB SPANS THE PROJECT BY DEFAULT

    Every other tab on this page is build-scoped, and the build switcher above
    them is what makes that coherent. Bugs were too — but the Overview reports
    `project._count.bugs`, which counts the whole project, so a project with a
    hundred builds announced 2,280 defects and then showed the twenty logged
    against whichever build happened to be selected. Two numbers that far apart
    on one screen read as lost data, not as two different questions.

    So this list answers the question the headline number asks, and the toggle
    narrows it to one build for anyone who wants that instead.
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
    return `/app/admin/projects/${id}?${sp.toString()}`
  }
  // Paging keeps the scope; changing the scope drops the page, because page 7
  // of one build is not page 7 of the project.
  const bugPageHref = (target: number): string =>
    bugQueryString({ bugPage: target > 1 ? String(target) : undefined })
  const bugScopeHref = (scope: 'build' | 'project'): string =>
    bugQueryString({ bugScope: scope === 'build' ? 'build' : undefined, bugPage: undefined })
  const newBuildModalOpen = edit === 'new-build'

  /**
   * Each of these backs exactly one section (or, for the default-build
   * lookup, one modal) — fetching all of them on every visit meant opening
   * Materials waited on the tester pool, the bug list, the cross-build
   * report aggregation and three other things Materials never renders.
   * Gating each fetch on the section (or modal) that actually reads it means
   * a visit only pays for the data it shows; `loading.tsx` already covers
   * the brief gap while that narrower set of fetches resolves.
   */
  // Started here so it runs alongside the batch below. Project-wide, every build.
  const bugAnalyticsPromise =
    section === 'dashboard'
      ? serverFetchOrNull<ProjectBugAnalyticsData>(`reports/by-project/${project.id}/bug-analytics`)
      : Promise.resolve(null)
  // The build's scenarios, for the Test reports tab (grouping and the add form).
  const scenarios =
    section === 'testing'
      ? await serverFetchOrNull<readonly ScenarioRow[]>(`builds/${activeBuildId}/test-scenarios`)
      : null

  const [bugs, features, buildSummaryData, testCases, projectReport, projectRatings] =
    await Promise.all([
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
        : Promise.resolve({ error: 'forbidden' as const }),
      section === 'features'
        ? serverFetchOrNull<
            readonly { id: string; name: string; createdAt: string; _count: { bugs: number } }[]
          >(`projects/${project.id}/features`, { query: { buildId: activeBuildId } })
        : Promise.resolve(null),
      /*
        Fetched for the DASHBOARD, which is where the "Build summary" panel is
        rendered. It used to be fetched for `build`, which renders "Build
        details" and never reads this — so the panel had a null on every
        dashboard and showed "Summary could not be loaded" permanently, on
        every project, while the endpoint behind it was returning 200 the
        whole time.
      */
      section === 'dashboard'
        ? serverFetchOrNull<BuildSummary>(`builds/${activeBuildId}/summary`)
        : Promise.resolve(null),
      section === 'testing'
        ? loadList<TestCaseRow>('test-cases', {
            page: casePage,
            limit: CASE_PAGE_SIZE,
            query: { buildId: activeBuildId },
          })
        : Promise.resolve({ error: 'forbidden' as const }),
      // Same by-project report the Reports module's "By project" section
      // renders — reused for the Overview tab's summary rather than a second
      // aggregation. Rolled up across every build, unlike `buildSummaryData`.
      section === 'dashboard'
        ? serverFetchOrNull<ProjectReportSummary>(`reports/by-project/${project.id}`)
        : Promise.resolve(null),
      // Only the New build modal reads this, and that modal opens from every
      /**
       * Ratings already left on this project, so the roster can say which
       * testers this viewer has rated. Only needed where the column renders.
       */
      section === 'testers'
        ? serverFetchOrNull<readonly ProjectRatingRow[]>('ratings', {
            query: { projectId: project.id, subjectType: 'TESTER', limit: 100 },
          })
        : Promise.resolve(null),
    ])
  const bugAnalytics = await bugAnalyticsPromise
  /* The Bugs tab shows where each report stands with triage, and offers it. */
  const triageState = section === 'bugs' && showsTriage ? await loadTriageState(project.id) : null
  const bugTriage = triageState && 'ok' in triageState ? triageState.ok : null
  const canTriage = bugTriage?.canRun ?? false
  /* The key triage runs on is chosen in Settings; the API answers only for those who may run triage. */
  const triageKeys = section === 'settings' && showsTriage ? await loadAiKeys(project.id) : null

  /**
   * The badge catalogue, for the award modal's options. Seeded platform
   * configuration rather than per-project data, so it is fetched only where
   * the control that needs it renders.
   */
  const badgeCatalogue =
    section === 'testers' ? await serverFetchOrNull<readonly BadgeOption[]>('badges') : null
  /* One source for every "what should this be tested on" picker — see
     `lib/catalog/target-options`. Countries come from the same list the
     location pickers use, so a project target and an address agree on what a
     country is. */
  const targets = await loadTargetOptions()
  const countries = countryOptions()
  const transitions = allowedTransitions(project.status)
  const priority = isProjectPriority(project.priority) ? project.priority : 'NORMAL'

  const detailPath = `/app/admin/projects/${project.id}`
  const closedHref = (() => {
    const sp = new URLSearchParams()
    if (section !== SECTIONS[0].value) sp.set('section', section)
    if (buildId) sp.set('buildId', buildId)
    const qs = sp.toString()
    return qs ? `${detailPath}?${qs}` : detailPath
  })()
  /**
   * A failed modal save reopens the dialog with `?error=`. The action sends a
   * fixed code, never the API's own message — the page owns the wording, and
   * nothing lower-level than these strings reaches the screen.
   */
  /**
   * Outcomes that land on the page itself rather than inside a dialog —
   * inviting testers, and rating one from the roster. `invite-failed` carries
   * the API's own sentence in `?detail=`, because "Testers cannot be added to
   * a paused, completed or cancelled project" tells the reader what to do and
   * a generic retry message does not.
   */
  /*
    Three tones, not two. "Created, but one optional field did not save" is
    neither a success nor a failure, and painting it red made a working build
    look broken — `test-type-unset` and `build-details-unsaved` are both that
    shape.
  */
  const PAGE_NOTICES: Record<string, { tone: 'success' | 'error' | 'warning'; message: string }> = {
    invited: { tone: 'success', message: 'The testers have been invited.' },
    'triage-key-saved': { tone: 'success', message: 'The AI key for triage is saved.' },
    'triage-key-failed': {
      tone: 'error',
      message: 'That AI key could not be chosen. Pick one from the list and try again.',
    },
    'status-changed': { tone: 'success', message: 'The project status has been updated.' },
    'delivery-saved': { tone: 'success', message: 'Priority and progress are saved.' },
    'delivery-failed': {
      tone: 'error',
      message: 'Priority and progress could not be saved.',
    },
    'status-illegal': {
      tone: 'error',
      message:
        'That status change is no longer allowed — someone may have moved this project already. Reload the page.',
    },
    'status-forbidden': {
      tone: 'error',
      message: 'That status change is not yours to make on this project.',
    },
    'status-failed': {
      tone: 'error',
      message: 'The status could not be changed. Try again in a moment.',
    },
    'material-added': { tone: 'success', message: 'The material has been attached.' },
    'material-removed': { tone: 'success', message: 'The material has been removed.' },
    'material-missing': {
      tone: 'error',
      message: 'That material no longer exists — someone may have removed it already.',
    },
    'material-forbidden': { tone: 'error', message: 'That material is not yours to change.' },
    'material-conflict': {
      tone: 'error',
      message: 'That material could not be changed. Reload the page.',
    },
    'feature-added': { tone: 'success', message: 'The feature has been added.' },
    'feature-removed': { tone: 'success', message: 'The feature has been removed.' },
    'feature-invalid': { tone: 'error', message: 'That feature name was not accepted.' },
    'feature-conflict': {
      tone: 'error',
      message: 'This build already has a feature with that name.',
    },
    'feature-missing': {
      tone: 'error',
      message: 'That feature no longer exists — someone may have removed it already.',
    },
    'feature-forbidden': { tone: 'error', message: 'That feature is not yours to change.' },
    'feature-failed': { tone: 'error', message: 'The feature could not be saved. Try again.' },
    'archive-forbidden': { tone: 'error', message: 'This project is not yours to archive.' },
    'archive-conflict': {
      tone: 'error',
      message: 'This project cannot be archived in its current state.',
    },
    'archive-missing': { tone: 'error', message: 'This project no longer exists.' },
    'archive-invalid': { tone: 'error', message: 'This project could not be archived.' },
    'archive-failed': { tone: 'error', message: 'The project could not be archived. Try again.' },
    'build-details-unsaved': {
      tone: 'warning',
      message:
        'The build was created, but its details did not save. Open Build details and set them.',
    },
    'test-case-created': { tone: 'success', message: 'The test case has been created.' },
    'test-case-assigned': { tone: 'success', message: 'The test case has been assigned.' },
    'test-case-invalid': {
      tone: 'error',
      message: 'That test case was not accepted. Check the fields.',
    },
    'test-case-conflict': {
      tone: 'error',
      message: 'That tester already has this test case.',
    },
    'test-case-missing': { tone: 'error', message: 'That test case no longer exists.' },
    'test-case-forbidden': { tone: 'error', message: 'That test case is not yours to change.' },
    'test-case-failed': { tone: 'error', message: 'The test case could not be saved. Try again.' },
    'test-case-assign-refused': { tone: 'error', message: 'The test case was not assigned.' },
    'material-invalid': {
      tone: 'error',
      message: 'That material was not accepted. Check the title and the file or link.',
    },
    'material-empty': {
      tone: 'error',
      message: 'Upload a document or paste a link — a material needs one of the two.',
    },
    'material-failed': {
      tone: 'error',
      message: 'The material could not be attached. Try again in a moment.',
    },
    'assignment-updated': { tone: 'success', message: 'That assignment has been updated.' },
    'assignments-none': {
      tone: 'warning',
      message: 'Nothing was selected, so nothing changed.',
    },
    'assignment-removed': {
      tone: 'success',
      message:
        'That tester is off this build. Their bug reports, payments and history are unchanged.',
    },
    'assignment-missing': {
      tone: 'error',
      message: 'That assignment no longer exists — someone may have changed it. Reload the page.',
    },
    'assignment-forbidden': {
      tone: 'error',
      message: 'That change is not yours to make on this project.',
    },
    'assignment-failed': {
      tone: 'error',
      message: 'The assignment could not be updated. Try again in a moment.',
    },
    'assignment-refused': { tone: 'error', message: 'The assignment could not be updated.' },
    'test-type-unset': {
      tone: 'warning',
      message:
        'The project was created, but the type of testing did not save. Set it in Build details.',
    },
    'invite-failed': { tone: 'error', message: 'Those testers could not be invited.' },
    'rating-saved': { tone: 'success', message: 'Your rating has been saved.' },
    'rating-duplicate': {
      tone: 'error',
      message: 'You have already rated this tester on that project.',
    },
    'rating-not-worked-together': {
      tone: 'error',
      message: 'That tester did not work on this project.',
    },
    'rating-forbidden': { tone: 'error', message: 'You do not have permission to leave ratings.' },
    'rating-needs-project': { tone: 'error', message: 'Choose the project the rating is about.' },
    'rating-invalid': { tone: 'error', message: 'Give a score from 1 to 5.' },
    'rating-failed': { tone: 'error', message: 'The rating could not be saved. Try again.' },
    'badge-awarded': { tone: 'success', message: 'The badge has been awarded.' },
    'badge-duplicate': {
      tone: 'error',
      message: 'You have already awarded that badge to this tester on this project.',
    },
    'badge-not-worked-together': {
      tone: 'error',
      message: 'That tester did not work on this project.',
    },
    'badge-forbidden': { tone: 'error', message: 'You do not have permission to award badges.' },
    'badge-invalid': { tone: 'error', message: 'Choose a badge to award.' },
    'badge-failed': { tone: 'error', message: 'The badge could not be awarded. Try again.' },
    'scenario-created': { tone: 'success', message: 'The scenario has been added.' },
    'scenario-removed': {
      tone: 'success',
      message: 'The scenario has been removed. Its test cases are kept, ungrouped.',
    },
    'scenario-invalid': {
      tone: 'error',
      message: 'Give the scenario a title of 3 characters or more.',
    },
    'scenario-missing': { tone: 'error', message: 'That scenario no longer exists.' },
    'scenario-forbidden': {
      tone: 'error',
      message: 'Scenarios on this build are not yours to change.',
    },
    'scenario-conflict': { tone: 'error', message: 'The scenario could not be saved.' },
    'scenario-failed': { tone: 'error', message: 'The scenario could not be saved. Try again.' },
    'applications-opened': {
      tone: 'success',
      message:
        'Verified testers can now apply to this build. Decide on them under Testing reviews.',
    },
    'applications-closed': { tone: 'success', message: 'This build no longer takes applications.' },
    'applications-forbidden': {
      tone: 'error',
      message: 'Opening a build to applications needs the right to staff this project.',
    },
    'applications-missing': { tone: 'error', message: 'That build no longer exists.' },
    'applications-invalid': { tone: 'error', message: 'That change was not recognised.' },
    'applications-conflict': { tone: 'error', message: 'That change could not be made.' },
    'applications-failed': { tone: 'error', message: 'That change did not save. Try again.' },
  }
  /*
    The bulk update reports NUMBERS, so its two notices are built rather than
    looked up. "Done" is not an answer when someone selected forty testers and
    thirty-seven moved — especially when the status was REMOVED.
  */
  const bulkCount = Number(resolvedSearchParams.count ?? '0')
  const bulkFailed = Number(resolvedSearchParams.failed ?? '0')
  const plural = (n: number) => `${n} assignment${n === 1 ? '' : 's'}`
  const bulkNotice: { tone: 'success' | 'error' | 'warning'; message: string } | undefined =
    resolvedSearchParams.notice === 'assignments-updated'
      ? { tone: 'success', message: `${plural(bulkCount)} updated.` }
      : resolvedSearchParams.notice === 'assignments-partial'
        ? {
            tone: 'warning',
            message: `${plural(bulkCount)} updated. ${bulkFailed} could not be changed — reload to see where they stand. Someone who declined or was removed comes back only if the project has a free seat and they can still be assigned. An invited tester is put to work only while the project takes testers and they can still be assigned.`,
          }
        : undefined

  const pageNotice =
    bulkNotice ??
    (resolvedSearchParams.notice ? PAGE_NOTICES[resolvedSearchParams.notice] : undefined)

  const MODAL_ERRORS: Record<string, string> = {
    'build-name-taken': 'Another build on this project already uses that name.',
    'build-create-failed': 'The build could not be created. Try again.',
    'build-rename-failed': 'The build could not be renamed. Try again.',
    'build-save-failed': 'The build could not be saved. Try again.',
    'brief-save-failed': 'The brief could not be saved. Try again.',
  }
  // A refused brief or build save carries the API's sentence ("End date must
  // be on or after the start date"), which says what to change.
  const modalError = resolvedSearchParams.error
    ? ((resolvedSearchParams.error === 'brief-save-failed' ||
      resolvedSearchParams.error === 'build-save-failed'
        ? resolvedSearchParams.detail
        : undefined) ??
      MODAL_ERRORS[resolvedSearchParams.error] ??
      'That did not save. Try again.')
    : null

  const modalErrorNote = modalError ? (
    <p
      role="alert"
      style={{
        margin: 0,
        padding: 'var(--space-3) var(--space-4)',
        borderRadius: 'var(--radius-card)',
        background: 'var(--status-error-bg)',
        color: 'var(--status-error-fg)',
        fontSize: 'var(--type-body-sm-size)',
      }}
    >
      {modalError}
    </p>
  ) : null

  const briefModalOpen = edit === 'brief'
  const renameBuildModalOpen = edit === 'rename-build'
  const buildDetailsModalOpen = edit === 'build-details'
  const activeBuild = project.builds.find((b) => b.id === activeBuildId)

  /**
   * What this list shows: only what Build details does not.
   *
   * Window, target countries, target languages and testing instructions were
   * rendered by this panel AND by Build details. They are not two facts that
   * agree -- the new-project wizard writes one set of answers to the project
   * and to its first build -- so the two panels restated one input, and once
   * a build was edited they disagreed with nothing to say which governed.
   * The build's copy governs, so the duplicates come out of here.
   *
   * `summary` carries the same text the removed instructions did, because
   * the wizard fills both from one field. The project's own columns are
   * untouched and "Edit the brief" still sets them.
   *
   * ── EXCEPT WHEN THE TWO GENUINELY DIFFER
   *
   * That de-duplication assumes one input filled both, which is true of every
   * project the wizard created and false of every project the migration
   * created. There, the project's instructions come from the old system's
   * scope / out-of-scope columns and the build's come from its test-data
   * column — different fields, different text. Dropping the project's copy
   * hid the scope of every project carried over by that migration: stored,
   * editable through "Edit the brief", and rendered nowhere, which is what
   * "none of the project details are populated" turned out to mean.
   *
   * So it is shown when it says something the build does not.
   */
  const projectInstructions = project.instructions?.trim()
  const buildInstructions = buildDetail?.instructions?.trim()
  const showProjectInstructions = !!projectInstructions && projectInstructions !== buildInstructions

  const overview: DescriptionItem[] = [
    { label: 'Reference', value: <Mono>{project.reference}</Mono> },
    {
      label: 'Organisation',
      value: (
        <span
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 'var(--space-3)',
            flexWrap: 'wrap',
          }}
        >
          <Link
            href={`/app/admin/organisations/${project.organisation.id}`}
            style={{
              color: 'var(--text-brand)',
              textDecoration: 'underline',
              textUnderlineOffset: 3,
            }}
          >
            {project.organisation.name}
          </Link>
          <StatusBadge status={project.organisation.status} />
        </span>
      ),
    },
    { label: 'Raised by', value: personName(project.createdBy) },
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
    ...(showProjectInstructions
      ? [
          {
            label: 'Scope',
            wide: true,
            value: <Prose>{projectInstructions}</Prose>,
          },
        ]
      : []),
  ]

  /** Mirrors `assertMayRate` on the API: an invitation never taken up is not work. */
  const RATEABLE_ASSIGNMENTS = new Set(['ACCEPTED', 'ACTIVE', 'COMPLETED'])

  /**
   * The roster, narrowed by the panel's own filters.
   *
   * Applied to the already-loaded array because `project.assignments` comes
   * embedded in the project read and holds at most one row per tester per
   * build — there is no page to fetch and nothing to paginate.
   */
  const rosterSearch = (resolvedSearchParams.rosterSearch ?? '').trim()
  const rosterStatus = resolvedSearchParams.rosterStatus ?? ''
  const rosterTerms = rosterSearch.toLowerCase().split(/\s+/).filter(Boolean)
  const roster = project.assignments.filter((row) => {
    if (rosterStatus && row.status !== rosterStatus) return false
    if (rosterTerms.length === 0) return true
    // Every term must match somewhere, so "priya sharma" finds a person whose
    // name is split across two fields — the same rule the API's own search uses.
    const haystack = [row.tester.firstName, row.tester.lastName, row.tester.email]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
    return rosterTerms.every((term) => haystack.includes(term))
  })

  const canRate = user.role === 'ADMIN' || user.role === 'SUB_ADMIN'
  const canReadTesters = hasPermission(user, 'tester.read')

  const ratingTarget =
    canRate && resolvedSearchParams.rate
      ? project.assignments.find(
          (a) => a.tester.id === resolvedSearchParams.rate && RATEABLE_ASSIGNMENTS.has(a.status),
        )
      : undefined

  /**
   * Same gate as rating, deliberately: the API runs a badge award through
   * `assertWorkedTogether`, the very rule behind a rating, so the two
   * controls appear and disappear together rather than offering one where
   * the other would be refused.
   */
  const badgeTarget =
    canRate && resolvedSearchParams.award
      ? project.assignments.find(
          (a) => a.tester.id === resolvedSearchParams.award && RATEABLE_ASSIGNMENTS.has(a.status),
        )
      : undefined

  /**
   * Who this viewer has already rated on this project. Their OWN ratings
   * only — someone else rating the same tester does not use up their turn,
   * and the API keys uniqueness on the author.
   */
  const ratedByMe = new Set(
    (projectRatings ?? [])
      .filter((r) => r.author?.id === user.id && r.subjectUser?.id)
      .map((r) => r.subjectUser!.id),
  )

  const assignmentColumns: readonly TableColumn<ProjectAssignmentRow>[] = [
    {
      key: 'tester',
      header: 'Tester',
      render: (row) => (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 'var(--space-3)' }}>
          <Avatar
            name={personName(row.tester)}
            fileId={row.tester.avatarFileId ?? null}
            size="sm"
          />
          <span>{personName(row.tester)}</span>
        </span>
      ),
      renderSecondary: (row) => row.tester.email,
    },
    {
      key: 'status',
      header: 'Assignment',
      render: (row) => <StatusBadge status={row.status} />,
    },
    {
      /**
       * Taking a tester off the build, on the row it belongs to.
       *
       * This replaces reaching for a dropdown of every tester in a panel
       * underneath — picking the wrong name there was one mis-click, with
       * nothing on screen to check it against.
       *
       * `ConfirmSubmit` arms first and asks second, and the question names
       * both the person and what actually happens: the record is kept, which
       * is the part someone hesitating over a trash icon needs to know.
       */
      key: 'remove',
      header: '',
      align: 'right' as const,
      interactive: true,
      render: (row: ProjectAssignmentRow) =>
        capabilities.canAssignTesters && row.status !== 'REMOVED' ? (
          <form action={updateAssignment}>
            <input type="hidden" name="id" value={project.id} />
            <input type="hidden" name="buildId" value={activeBuildId} />
            <input type="hidden" name="testerId" value={row.tester.id} />
            <input type="hidden" name="status" value="REMOVED" />
            <ConfirmSubmit
              question={`Take ${personName(row.tester)} off this build? Their bug reports, payments and history are kept.`}
              confirmLabel="Yes, remove"
              pendingLabel="Removing…"
              iconLeft="user-minus"
              size="sm"
            >
              Remove
            </ConfirmSubmit>
          </form>
        ) : null,
    },
    {
      /**
       * What the invitation asked this tester to cover. Blank for the many
       * assignments made before the workspace existed, and for any made
       * without specifying — which stays a legitimate choice.
       */
      key: 'coverage',
      header: 'Covers',
      render: (row) => {
        const device = row.assignedDevice
          ? [row.assignedDevice.manufacturer, row.assignedDevice.model].filter(Boolean).join(' ') ||
            row.assignedDevice.type
          : null
        const browser = row.assignedBrowser
          ? `${row.assignedBrowser.browser.name}${row.assignedBrowser.browserVersion ? ` ${row.assignedBrowser.browserVersion.version}` : ''}`
          : null
        return [device, browser].filter(Boolean).join(' · ') || '—'
      },
    },
    {
      key: 'country',
      header: 'Country',
      render: (row) => row.tester.testerProfile?.countryCode ?? '—',
    },
    {
      key: 'rating',
      header: 'Rating',
      align: 'right',
      render: (row) => formatRating(row.tester.testerProfile?.ratingAverage),
    },
    {
      key: 'invited',
      header: 'Invited',
      align: 'right',
      render: (row) => formatDate(row.invitedAt),
    },
    {
      key: 'responded',
      header: 'Responded',
      align: 'right',
      render: (row) => formatDate(row.respondedAt),
    },
    /**
     * Paying a tester from the assignment that earned it.
     *
     * The same link as the one on the tester's own record, carrying the
     * project so the payment says what it was for. Both are shortcuts into
     * the one transaction form — there is a single ledger, and this is a
     * second door to it rather than a second way of doing it.
     *
     * `interactive` keeps the cell out of the row's own link: an `<a>`
     * inside an `<a>` is a hydration error, not a styling quirk.
     */
    ...(canWriteTransactions
      ? [
          {
            key: 'payout',
            header: '',
            align: 'right' as const,
            interactive: true,
            render: (row: ProjectAssignmentRow) => (
              /*
               * Credit the tester's wallet for the assignment that earned it.
               * The bank transfer is not offered here: it answers the tester's
               * payout request, not one build, and is recorded from their
               * Payment tab or Pending payments.
               */
              <Button
                href={`/app/admin/transactions/new?type=TESTER_EARNING&counterpartyId=${row.tester.id}&projectId=${project.id}&buildId=${row.buildId || activeBuildId}`}
                variant="ghost"
                size="sm"
                iconLeft="plus"
              >
                Credit
              </Button>
            ),
          },
        ]
      : []),
    /**
     * Rate this tester for their work on this project.
     *
     * Same action and same endpoint as the tester record's own rating table —
     * one flow with two doors, per the ask that ratings be reachable from a
     * build assignment as well as from a profile. `returnTo` brings the
     * person back to this roster rather than to the tester's record.
     *
     * Hidden where the API would refuse it: already rated by this viewer, or
     * an invitation never taken up, since `assertMayRate` requires the
     * assignment to have reached ACTIVE or COMPLETED. `interactive` keeps the
     * cell out of the row's own link.
     */
    ...(canRate
      ? [
          {
            key: 'rate',
            header: '',
            align: 'right' as const,
            interactive: true,
            render: (row: ProjectAssignmentRow) =>
              ratedByMe.has(row.tester.id) ? (
                <span style={{ color: 'var(--text-muted)', fontSize: 'var(--type-body-sm-size)' }}>
                  Rated
                </span>
              ) : RATEABLE_ASSIGNMENTS.has(row.status) ? (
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
           * Award a badge for this work — the named counterpart to the score
           * beside it. Unlike Rate, this has no "already done" state: a
           * tester can earn several different badges on one project, and the
           * API refuses only a repeat of the SAME badge from the same person.
           */
          {
            key: 'badge',
            header: '',
            align: 'right' as const,
            interactive: true,
            render: (row: ProjectAssignmentRow) =>
              RATEABLE_ASSIGNMENTS.has(row.status) ? (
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
      : []),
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
    { key: 'reporter', header: 'Reported by', render: (row) => personName(row.reportedBy) },
    { key: 'logged', header: 'Logged', align: 'right', render: (row) => formatDate(row.createdAt) },
    lastEditedColumn<ProjectBugRow>(),
    ...(bugTriage
      ? [
          {
            key: 'triage',
            header: 'Triage',
            interactive: true,
            render: (row: ProjectBugRow) => {
              const state = bugTriage.bugs.find((b) => b.bugId === row.id)
              return state ? (
                <BugTriageStatus
                  state={state}
                  issueHref={state.issueId ? `/app/admin/triage/${state.issueId}` : null}
                />
              ) : null
            },
          },
        ]
      : []),
  ]

  return (
    <DetailShell
      crumbs={[{ label: 'Projects', href: '/app/admin/projects' }, { label: project.reference }]}
      eyebrow="Delivery"
      title={project.title}
      badges={
        <>
          <StatusBadge status={project.status} />
          <Badge tone={priority === 'URGENT' || priority === 'HIGH' ? 'warning' : 'neutral'}>
            {priority}
          </Badge>
        </>
      }
      subtitle={
        <>
          {project.reference} · {project.organisation.name} · raised by{' '}
          {personName(project.createdBy)} on {formatDate(project.createdAt)}
        </>
      }
      tabs={
        /*
         * The build controls sit ABOVE the tabs, not beside them, matching
         * the customer portal.
         *
         * Every tab below is scoped to the selected build, so the picker is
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
              three buttons it pushed this row past a phone viewport. */}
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
            {capabilities.canUpdate ? (
              <>
                <Button
                  href={`${detailPath}?section=${section}&buildId=${activeBuildId}&edit=rename-build`}
                  variant="primary"
                  size="sm"
                >
                  Rename
                </Button>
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
            {/*
              Read-only, so gated on project.read rather than canUpdate —
              reusing the same permission the page itself already required to
              render at all. `prefetch={false}` is load-bearing: without it
              Next generates the file on hover, same as the Reports page's
              own download button.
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
          </div>

          <SectionTabs
            basePath={detailPath}
            tabs={visibleSections}
            active={section}
            preserve={{ buildId }}
          />
        </div>
      }
      aside={
        /*
         * Status and Priority sit with Build details, not the Dashboard.
         *
         * The Dashboard is where you read how the work is going; these two
         * are the controls that change it. Keeping administration next to
         * the build being administered matches the customer portal, which
         * moved for the same reason.
         *
         * "At a glance" and "Managers" stay: three counts and a list of
         * owners are reporting, not administration.
         */
        section === 'build' ? (
          <>
            <Panel
              title="Status"
              description={`Now ${titleCase(project.status).toLowerCase()}. Only legal moves are listed.`}
            >
              {!capabilities.canChangeStatus ? (
                <Muted>
                  You can read this project but not move it. That needs the project.write
                  permission.
                </Muted>
              ) : transitions.length === 0 ? (
                <Muted>
                  A cancelled project is closed for good. Raise a new one to run this scope again.
                </Muted>
              ) : (
                <form action={changeProjectStatus} style={stackStyle}>
                  <input type="hidden" name="id" value={project.id} />
                  <Field label="Move to" htmlFor="status-next">
                    <Select
                      id="status-next"
                      name="status"
                      required
                      defaultValue={transitions[0]}
                      options={transitions.map((value) => ({ value, label: titleCase(value) }))}
                    />
                  </Field>
                  <Field
                    label="Note"
                    htmlFor="status-note"
                    hint="Recorded on the audit trail. Not sent to the customer."
                  >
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
            </Panel>

            <Panel
              title="Priority and progress"
              description="Progress is the figure the delivery team reports, not a computed one."
            >
              {capabilities.canUpdate ? (
                <form action={updateProjectDelivery} style={stackStyle}>
                  <input type="hidden" name="id" value={project.id} />
                  <input type="hidden" name="section" value={section} />
                  <input type="hidden" name="buildId" value={activeBuildId} />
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
                  <Field label="Progress" htmlFor="progress" hint="A whole percentage, 0 to 100.">
                    <Input
                      id="progress"
                      name="progressPercent"
                      type="number"
                      min={0}
                      max={100}
                      step={1}
                      defaultValue={project.progressPercent}
                    />
                  </Field>
                  <ProgressBar percent={project.progressPercent} />
                  <SubmitButton variant="secondary" fullWidth pendingLabel="Saving…">
                    Save priority and progress
                  </SubmitButton>
                </form>
              ) : (
                <div style={stackStyle}>
                  <ProgressBar percent={project.progressPercent} />
                  <Muted>Editing needs the project.write permission.</Muted>
                </div>
              )}
            </Panel>
          </>
        ) : section === 'dashboard' ? (
          <>
            <Panel title="At a glance">
              <DescriptionList
                items={[
                  {
                    label: 'Testers on the roster',
                    value: project.maxTesters
                      ? `${project.distinctTesterCount} / ${project.maxTesters}`
                      : String(project.distinctTesterCount),
                  },
                  { label: 'Bugs logged', value: String(project._count.bugs) },
                  { label: 'Materials attached', value: String(project._count.materials) },
                ]}
              />
            </Panel>

            {/*
              In the aside, matching the customer portal.

              What is left after the de-duplication is a short column of facts
              about the project -- a reference, where it sits in its lifecycle,
              the platforms in scope, the ask. That is reference material, and
              it reads better beside the reporting than above it, where it
              pushed the metrics this tab exists for below the fold.
            */}
            <Panel
              title="Project brief"
              description="The project itself. Per-cycle detail is in Build details."
              actions={
                capabilities.canUpdate ? (
                  <Button
                    href={`${detailPath}?section=${section}&edit=brief`}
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

            <Panel
              title="Managers"
              description="Internal owners. Assigned from the managers section."
            >
              {project.managers.length === 0 ? (
                <Muted>No manager oversees this project yet.</Muted>
              ) : (
                <ul style={listResetStyle}>
                  {project.managers.map((row) => (
                    <li key={row.manager.id} style={rowStyle}>
                      <div
                        style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-1)' }}
                      >
                        <span style={{ fontSize: 'var(--type-body-sm-size)' }}>
                          {personName(row.manager)}
                        </span>
                        <Caption>Since {formatDate(row.assignedAt)}</Caption>
                      </div>
                      <RoleBadge role={row.manager.role} />
                    </li>
                  ))}
                </ul>
              )}
            </Panel>
          </>
        ) : undefined
      }
    >
      {pageNotice ? (
        <p
          role="status"
          style={{
            margin: 0,
            padding: 'var(--space-4) var(--space-5)',
            borderRadius: 'var(--radius-card)',
            background:
              pageNotice.tone === 'success'
                ? 'var(--status-success-bg)'
                : pageNotice.tone === 'warning'
                  ? 'var(--status-warning-bg)'
                  : 'var(--status-error-bg)',
            color:
              pageNotice.tone === 'success'
                ? 'var(--status-success-fg)'
                : pageNotice.tone === 'warning'
                  ? 'var(--status-warning-fg)'
                  : 'var(--status-error-fg)',
            fontSize: 'var(--type-body-sm-size)',
          }}
        >
          {pageNotice.message}
          {resolvedSearchParams.detail ? ` ${resolvedSearchParams.detail}` : ''}
        </p>
      ) : null}

      {section === 'dashboard' ? (
        <>
          {/*
            Moved off Build details.

            Build details is what this test cycle IS; how it is going belongs
            with the other reporting, on the Dashboard. It sits beside the
            project-wide panel below rather than replacing it: same metrics,
            two different scopes, so each says which scope it covers in its
            own title.
          */}
          <Panel
            title={`Build summary — ${activeBuild?.name ?? 'this build'}`}
            description="Real-time metrics for this build — testers, bugs and test-case execution."
          >
            {!buildSummaryData ? (
              <Muted>Summary could not be loaded. Refresh in a moment.</Muted>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-6)' }}>
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))',
                    gap: 'var(--space-4)',
                  }}
                >
                  {[
                    { label: 'Testers', value: buildSummaryData.testerCount },
                    { label: 'Bugs', value: buildSummaryData.bugCount },
                    { label: 'Test cases', value: buildSummaryData.testCaseCount },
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

                <BarChart
                  title="Bugs by severity"
                  segments={Object.entries(buildSummaryData.bugsBySeverity).map(
                    ([label, value]) => ({
                      label: titleCase(label),
                      value,
                      tone: severityTone(label),
                    }),
                  )}
                />
                <BarChart
                  title="Bugs by status"
                  segments={Object.entries(buildSummaryData.bugsByStatus).map(([label, value]) => ({
                    label: titleCase(label),
                    value,
                    tone: statusTone(label),
                  }))}
                />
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

          <Panel
            title="Project summary"
            description="Real-time metrics across every build on this project — testers, bugs and test cases."
          >
            {!projectReport ? (
              <Muted>Summary could not be loaded. Refresh in a moment.</Muted>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-6)' }}>
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))',
                    gap: 'var(--space-4)',
                  }}
                >
                  {[
                    { label: 'Testers', value: projectReport.testerCount },
                    { label: 'Bugs', value: projectReport.bugs.total },
                    { label: 'Test cases', value: projectReport.testCaseCount },
                    { label: 'Builds', value: project.builds.length },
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

                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))',
                    gap: 'var(--space-6)',
                  }}
                >
                  <DonutChart
                    title="Bugs by severity"
                    href={`/app/admin/bugs?projectId=${project.id}`}
                    centerLabel={String(projectReport.bugs.total)}
                    segments={Object.entries(projectReport.bugs.bySeverity).map(
                      ([label, value]) => ({
                        label: titleCase(label),
                        value,
                        tone: severityTone(label),
                      }),
                    )}
                  />
                  <DonutChart
                    title="Bugs by type"
                    href={`/app/admin/bugs?projectId=${project.id}`}
                    centerLabel={String(
                      Object.values(projectReport.bugs.byType).reduce((a, b) => a + b, 0),
                    )}
                    segments={Object.entries(projectReport.bugs.byType).map(([label, value]) => ({
                      label: titleCase(label),
                      value,
                      tone: bugTypeTone(label),
                    }))}
                  />
                </div>

                <BarChart
                  title="Bugs by status"
                  href={`/app/admin/bugs?projectId=${project.id}`}
                  segments={Object.entries(projectReport.bugs.byStatus).map(([label, value]) => ({
                    label: titleCase(label),
                    value,
                    tone: statusTone(label),
                  }))}
                />

                <BarChart
                  title="Testers by country"
                  href={`${detailPath}?section=testers`}
                  segments={Object.entries(projectReport.testersByCountry).map(
                    ([label, value]) => ({
                      label,
                      value,
                      tone: 'info' as const,
                    }),
                  )}
                />
              </div>
            )}
          </Panel>

          <ProjectBugAnalytics data={bugAnalytics} />

          {capabilities.canUpdate ? (
            <Modal open={briefModalOpen} closedHref={closedHref} title="Edit the brief">
              <TrackedForm action={updateProjectBrief} style={stackStyle}>
                {modalErrorNote}
                <input type="hidden" name="section" value={section} />
                <input type="hidden" name="buildId" value={activeBuildId} />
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
              capabilities.canUpdate ? (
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
                        basePath="/app/admin/download"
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

      {capabilities.canUpdate && buildDetail ? (
        <Modal open={buildDetailsModalOpen} closedHref={closedHref} title="Edit build details">
          <TrackedForm action={updateBuild} style={stackStyle}>
            {modalErrorNote}
            <input type="hidden" name="section" value={section} />
            <input type="hidden" name="id" value={project.id} />
            <input type="hidden" name="buildId" value={activeBuildId} />

            <Field label="Name" htmlFor="build-name">
              <Input id="build-name" name="name" maxLength={120} defaultValue={buildDetail.name} />
            </Field>

            <div style={fieldGridStyle}>
              <Field
                label="Status"
                htmlFor="build-status"
                hint="A closed build takes no new bugs, test results or testers. Pick another status to reopen it."
              >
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

            <Field
              label="Test document"
              htmlFor="build-testDocument"
              hint="Optional. Assigned testers can download this."
            >
              <InlineFileUpload
                name="testDocumentFileId"
                endpoint="/app/admin/upload"
                scope="test-document"
                accept=".pdf,.doc,.docx,.xls,.xlsx,.txt,.csv"
                label="Upload a document"
                defaultFileId={buildDetail.testDocument?.id ?? ''}
                defaultFileName={buildDetail.testDocument?.originalName ?? ''}
              />
            </Field>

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

      {section === 'testers' ? (
        <>
          {capabilities.canAssignTesters ? (
            <Panel
              title="Applications"
              actions={
                <div style={{ display: 'flex', gap: 'var(--space-2)', flexWrap: 'wrap' }}>
                  <Button href="/app/admin/testing?section=applications" variant="ghost" size="sm">
                    Review applications
                  </Button>
                  {activeBuild?.status === 'CLOSED' ? null : (
                    <form action={setApplicationsOpen}>
                      <input type="hidden" name="id" value={project.id} />
                      <input type="hidden" name="buildId" value={activeBuildId} />
                      <input
                        type="hidden"
                        name="open"
                        value={buildDetail?.acceptsApplications ? 'false' : 'true'}
                      />
                      <SubmitButton variant="secondary" size="sm" pendingLabel="Saving…">
                        {buildDetail?.acceptsApplications
                          ? 'Close to applications'
                          : 'Open to applications'}
                      </SubmitButton>
                    </form>
                  )}
                </div>
              }
            >
              <Muted>
                {activeBuild?.status === 'CLOSED'
                  ? `${activeBuild.name} is closed, so it takes no new testers. Change its status to reopen it.`
                  : buildDetail?.acceptsApplications
                    ? `Verified testers can apply to ${activeBuild?.name ?? 'this build'}. Accepting one puts them on the roster.`
                    : `${activeBuild?.name ?? 'This build'} is invite-only. Open it to let verified testers apply.`}
              </Muted>
            </Panel>
          ) : null}
          <Panel
            title="Tester roster"
            description={
              rosterStatus || rosterSearch
                ? `${roster.length} of ${project.assignments.length} on ${activeBuild?.name ?? 'this build'}.`
                : `${project.assignments.length} tester${
                    project.assignments.length === 1 ? '' : 's'
                  } invited to ${activeBuild?.name ?? 'this build'}.`
            }
            flush
          >
            {/*
              Filtered here rather than through the API: the roster arrives
              embedded in the project read and is bounded by one row per
              tester per build, so there is nothing to paginate and a round
              trip would buy nothing. A GET form keeps this a Server
              Component, the same shape every other filter on this page uses.
            */}
            <LiveGetForm action={detailPath} style={ROSTER_FILTER_STYLE}>
              <input type="hidden" name="section" value="testers" />
              <input type="hidden" name="buildId" value={activeBuildId} />
              {/*
                The OTHER filter's term, carried through.

                Each form navigates using its own fields only, so without this
                the two would clobber each other — filter the roster and the
                invite search silently empties. That was true of the plain GET
                forms these replaced, but it mattered less when applying took
                a deliberate click; now that both apply as you type, wiping the
                neighbouring filter would happen constantly and by accident.
              */}
              <input type="hidden" name="testerSearch" value={testerSearch} />
              <Field label="Search roster" htmlFor="rosterSearch">
                <Input
                  id="rosterSearch"
                  name="rosterSearch"
                  type="search"
                  iconLeft="search"
                  defaultValue={rosterSearch}
                  placeholder="Name or email"
                />
              </Field>
              <Field label="Status" htmlFor="rosterStatus">
                <Select
                  id="rosterStatus"
                  name="rosterStatus"
                  defaultValue={rosterStatus}
                  options={[
                    { value: '', label: 'Any status' },
                    ...ASSIGNMENT_STATUSES.map((v) => ({ value: v, label: titleCase(v) })),
                  ]}
                />
              </Field>
              {/*
                No submit button. Every field applies itself — the status
                select the moment it changes, the text field a beat after the
                last keystroke — so a "Filter" button would only be a second
                way to do what already happened. `LiveFormStatus` takes its
                place while an update is in flight, and renders nothing when
                idle.
              */}
              <LiveFormStatus />
            </LiveGetForm>

            <Table
              ariaLabel="Tester roster"
              columns={assignmentColumns}
              rows={roster}
              rowKey={(row) => row.tester.id}
              /*
                Straight to the tester's record, as the customer portal's own
                roster already does.

                Two reasons a row stays unlinked. `testerProfile` is nullable
                and the route resolves a TesterProfile id, so linking with the
                user id would 404 on every row. And the destination needs
                tester.read: offering a link that only bounces the reader back
                is worse than not offering one.
              */
              rowHref={(row) =>
                canReadTesters && row.tester.testerProfile
                  ? `/app/admin/testers/${row.tester.testerProfile.id}`
                  : ''
              }
              style={bareTableStyle}
              emptyState={
                <div style={{ padding: 'var(--space-6)' }}>
                  <Muted>
                    Nobody is on this project yet. Invite verified testers below and they will be
                    asked to accept.
                  </Muted>
                </div>
              }
            />
          </Panel>

          {capabilities.canAssignTesters ? (
            <>
              {/*
                Staffing lives in the assignment workspace, not here.

                This used to be a checkbox grid over the top 40 testers by
                rating, with a search to reach anyone outside it. That is not
                an interface for a pool in the thousands: it could not filter
                by country, device, skill or availability, could not page, and
                gave no way to review who had been picked before inviting
                them. The workspace does all of it against the real query, so
                keeping a second, weaker way to do the same job only split the
                work between one surface that scales and one that does not.
              */}
              <Panel
                title="Staff this build"
                description="Search the whole tester pool, filter it, and invite in one pass."
              >
                <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
                  <Muted>
                    The assignment workspace searches every verified tester — by country, city,
                    device, operating system, browser, skills and rating — and keeps your selection
                    while you narrow it. Already-assigned testers are shown with their standing
                    rather than hidden.
                  </Muted>
                  {activeBuild?.status === 'CLOSED' ? (
                    <Muted>
                      {`${activeBuild.name} is closed, so it takes no new testers. Change its status to reopen it.`}
                    </Muted>
                  ) : (
                    <div>
                      <Button
                        href={`/app/admin/projects/${project.id}/assign?buildId=${activeBuildId}`}
                        variant="primary"
                        iconLeft="users-round"
                      >
                        Open assignment workspace
                      </Button>
                    </div>
                  )}
                </div>
              </Panel>

              {project.assignments.length > 0 ? (
                <Panel
                  title="Update assignments"
                  description="Narrow by status, tick who you mean, and set them all at once."
                >
                  {/*
                    Was a single `<select>` of every tester on the build plus
                    one submit. A build can carry 150 testers, and moving them
                    one at a time is 150 round trips to express what is nearly
                    always one decision about a group — "everyone who accepted
                    is now active". Same failure as the invite panel this page
                    used to carry: a control that cannot describe the task.
                  */}
                  <AssignmentBulkUpdate
                    projectId={project.id}
                    buildId={activeBuildId}
                    statuses={ASSIGNMENT_STATUSES}
                    action={updateAssignments}
                    assignments={project.assignments.map((row) => ({
                      testerId: row.tester.id,
                      name: personName(row.tester),
                      email: row.tester.email,
                      status: row.status,
                    }))}
                  />
                </Panel>
              ) : null}
            </>
          ) : (
            <Panel title="Invite testers">
              <Muted>
                Staffing this project needs the project.assign permission. Ask an administrator to
                grant it.
              </Muted>
            </Panel>
          )}
        </>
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
              description="Give it a title and either a link or a document to upload."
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
                    An upload control, not a text box for a file id. This used to
                    ask for "the id of a file already uploaded" — a value nobody
                    holds, since nothing on the page gave you one — so a document
                    could not be attached at all. The control posts the same
                    `fileId` the action already reads, so nothing else changed.
                    Builds are still shared by link; they are too large for this.
                  */}
                  <Field
                    label="Document"
                    htmlFor="material-file"
                    hint="Optional. Upload a file instead of a link — PDF, Word, Excel, text or CSV."
                  >
                    <InlineFileUpload
                      name="fileId"
                      endpoint="/app/admin/upload"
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
        <>
          <Panel
            title="Features"
            description="The tags a bug can be filed against. Delete one and any bug already carrying it just loses the tag — the report stays."
          >
            {!features ? (
              <Muted>Features could not be read.</Muted>
            ) : features.length === 0 ? (
              <Muted>No features listed yet.</Muted>
            ) : (
              <ul style={listResetStyle}>
                {features.map((feature) => (
                  <li key={feature.id} style={rowStyle}>
                    <div
                      style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-1)' }}
                    >
                      <span style={{ fontSize: 'var(--type-body-sm-size)' }}>{feature.name}</span>
                      <Caption>
                        {feature._count.bugs} bug{feature._count.bugs === 1 ? '' : 's'}
                      </Caption>
                    </div>
                    {capabilities.canManageMaterials ? (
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
            {capabilities.canManageMaterials ? (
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
        </>
      ) : null}

      {section === 'testing' ? (
        <>
          <Panel
            title="Test cases"
            description={
              'error' in testCases
                ? 'Test cases could not be loaded.'
                : `${testCases.meta.total} test case${testCases.meta.total === 1 ? '' : 's'} on ${activeBuild?.name ?? 'this build'}. A test case is a scripted check; a bug is a defect it can turn up — the two lists are kept separate.`
            }
          >
            {'error' in testCases ? (
              <Muted>
                {testCases.error === 'forbidden'
                  ? 'Reading test cases needs the project.read permission.'
                  : 'The testing service is unreachable. Refresh in a moment.'}
              </Muted>
            ) : testCases.items.length === 0 ? (
              <Muted>No test cases written for this build yet.</Muted>
            ) : (
              <ul style={listResetStyle}>
                {testCases.items.map((tc) => {
                  const assignableTesters = testersToAssign(
                    project.assignments,
                    new Set(tc.assignments.map((a) => a.tester.id)),
                  )
                  return (
                    <li
                      key={tc.id}
                      style={{ ...rowStyle, flexDirection: 'column', alignItems: 'stretch' }}
                    >
                      <details>
                        <summary
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: 'var(--space-3)',
                            cursor: 'pointer',
                            listStyle: 'none',
                          }}
                        >
                          <strong style={{ color: 'var(--text-primary)', flex: 1 }}>
                            {tc.title}
                          </strong>
                          {tc.scenario ? <Badge tone="info">{tc.scenario.title}</Badge> : null}
                          {tc.feature ? <Badge tone="neutral">{tc.feature}</Badge> : null}
                          <Caption>
                            {tc.assignments.length} assigned · {tc._count.reports} report
                            {tc._count.reports === 1 ? '' : 's'}
                          </Caption>
                        </summary>

                        <div
                          style={{
                            display: 'flex',
                            flexDirection: 'column',
                            gap: 'var(--space-4)',
                            marginTop: 'var(--space-4)',
                            paddingLeft: 'var(--space-2)',
                          }}
                        >
                          <DescriptionList
                            items={[
                              {
                                label: 'Description',
                                wide: true,
                                value: <Prose>{tc.description}</Prose>,
                              },
                              { label: 'Steps', wide: true, value: <Prose>{tc.steps}</Prose> },
                              {
                                label: 'Expected result',
                                wide: true,
                                value: <Prose>{tc.expectedResult}</Prose>,
                              },
                            ]}
                          />

                          <div>
                            <p
                              className="c4t-eyebrow"
                              style={{ color: 'var(--text-muted)', margin: '0 0 var(--space-2)' }}
                            >
                              Assigned testers
                            </p>
                            {tc.assignments.length === 0 ? (
                              <Muted>Nobody is assigned yet.</Muted>
                            ) : (
                              <ul style={{ ...listResetStyle, gap: 'var(--space-1)' }}>
                                {tc.assignments.map((a) => (
                                  <li key={a.id} style={{ fontSize: 'var(--type-body-sm-size)' }}>
                                    {personName(a.tester)}
                                  </li>
                                ))}
                              </ul>
                            )}
                            {capabilities.canManageTestCases && assignableTesters.length > 0 ? (
                              <form
                                action={assignTestCase}
                                style={{
                                  display: 'flex',
                                  gap: 'var(--space-2)',
                                  marginTop: 'var(--space-3)',
                                }}
                              >
                                <input type="hidden" name="id" value={project.id} />
                                <input type="hidden" name="testCaseId" value={tc.id} />
                                <input type="hidden" name="buildId" value={activeBuildId} />
                                <input type="hidden" name="casePage" value={casePage} />
                                <Select
                                  name="testerId"
                                  required
                                  placeholder="Pick a tester"
                                  options={assignableTesters.map((a) => ({
                                    value: a.tester.id,
                                    label: personName(a.tester),
                                  }))}
                                />
                                <SubmitButton variant="ghost" size="sm" pendingLabel="Assigning…">
                                  Assign
                                </SubmitButton>
                              </form>
                            ) : null}
                          </div>

                          <div>
                            <p
                              className="c4t-eyebrow"
                              style={{ color: 'var(--text-muted)', margin: '0 0 var(--space-2)' }}
                            >
                              Test reports
                            </p>
                            {tc.reports.length === 0 ? (
                              <Muted>No report filed yet.</Muted>
                            ) : (
                              <ul style={{ ...listResetStyle, gap: 'var(--space-3)' }}>
                                {tc.reports.map((r) => (
                                  <li key={r.id} style={{ fontSize: 'var(--type-body-sm-size)' }}>
                                    <span
                                      style={{
                                        display: 'inline-flex',
                                        alignItems: 'center',
                                        gap: 'var(--space-2)',
                                      }}
                                    >
                                      <StatusBadge status={r.result} />
                                      <StatusBadge status={r.reviewStatus} />
                                      <span>{personName(r.tester)}</span>
                                      <Caption>{formatDate(r.createdAt)}</Caption>
                                    </span>
                                    {r.notes ? (
                                      <p
                                        style={{
                                          margin: 'var(--space-1) 0 0',
                                          color: 'var(--text-secondary)',
                                        }}
                                      >
                                        {r.notes}
                                      </p>
                                    ) : null}
                                    {r.linkedBug ? (
                                      <Link
                                        href={`/app/admin/bugs/${r.linkedBug.id}`}
                                        style={{
                                          color: 'var(--text-brand)',
                                          textDecoration: 'underline',
                                          textUnderlineOffset: 3,
                                        }}
                                      >
                                        {r.linkedBug.reference} — {r.linkedBug.title}
                                      </Link>
                                    ) : null}
                                  </li>
                                ))}
                              </ul>
                            )}
                          </div>
                        </div>
                      </details>
                    </li>
                  )
                })}
              </ul>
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

          <Panel
            title="Scenarios"
            description="Named groups of this build's test cases. Removing one keeps its cases."
            actions={
              <Button href="/app/admin/testing?section=executions" variant="ghost" size="sm">
                Review executions
              </Button>
            }
          >
            {scenarios === null ? (
              <Muted>Scenarios could not be loaded. Refresh in a moment.</Muted>
            ) : scenarios.length === 0 ? (
              <Muted>No scenarios on this build.</Muted>
            ) : (
              <ul style={{ ...listResetStyle, gap: 'var(--space-2)' }}>
                {scenarios.map((sc) => (
                  <li key={sc.id} style={rowStyle}>
                    <span style={{ flex: 1 }}>
                      <strong style={{ color: 'var(--text-primary)' }}>{sc.title}</strong>{' '}
                      <Caption>
                        {sc._count.testCases} test case{sc._count.testCases === 1 ? '' : 's'}
                      </Caption>
                    </span>
                    {capabilities.canManageTestCases ? (
                      <form action={deleteScenario}>
                        <input type="hidden" name="id" value={project.id} />
                        <input type="hidden" name="buildId" value={activeBuildId} />
                        <input type="hidden" name="scenarioId" value={sc.id} />
                        <SubmitButton variant="ghost" size="sm" pendingLabel="Removing…">
                          Remove
                        </SubmitButton>
                      </form>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
            {capabilities.canManageTestCases ? (
              <form
                action={createScenario}
                style={{
                  display: 'flex',
                  alignItems: 'flex-end',
                  gap: 'var(--space-2)',
                  flexWrap: 'wrap',
                  marginTop: 'var(--space-4)',
                }}
              >
                <input type="hidden" name="id" value={project.id} />
                <input type="hidden" name="buildId" value={activeBuildId} />
                <Field label="New scenario" htmlFor="sc-title">
                  <Input id="sc-title" name="title" required minLength={3} maxLength={200} />
                </Field>
                <SubmitButton variant="secondary" size="sm" iconLeft="plus" pendingLabel="Adding…">
                  Add scenario
                </SubmitButton>
              </form>
            ) : null}
          </Panel>

          {capabilities.canManageTestCases ? (
            <Panel
              title="Add a test case"
              description="A scripted check testers on this build can be assigned to run."
            >
              <form action={createTestCase} style={stackStyle}>
                <input type="hidden" name="id" value={project.id} />
                <input type="hidden" name="buildId" value={activeBuildId} />
                <div style={fieldGridStyle}>
                  <Field label="Title" htmlFor="tc-title" required>
                    <Input id="tc-title" name="title" required minLength={3} maxLength={200} />
                  </Field>
                  <Field label="Feature" htmlFor="tc-feature" hint="Optional — free text.">
                    <Input id="tc-feature" name="feature" maxLength={160} />
                  </Field>
                  {scenarios && scenarios.length > 0 ? (
                    <Field label="Scenario" htmlFor="tc-scenario" hint="Optional.">
                      <Select
                        id="tc-scenario"
                        name="scenarioId"
                        defaultValue=""
                        options={[
                          { value: '', label: 'None' },
                          ...scenarios.map((sc) => ({ value: sc.id, label: sc.title })),
                        ]}
                      />
                    </Field>
                  ) : null}
                </div>
                <Field label="Description" htmlFor="tc-description" required>
                  <Textarea
                    id="tc-description"
                    name="description"
                    rows={3}
                    required
                    minLength={5}
                  />
                </Field>
                <Field label="Steps" htmlFor="tc-steps" required>
                  <Textarea id="tc-steps" name="steps" rows={4} required minLength={5} />
                </Field>
                <Field label="Expected result" htmlFor="tc-expectedResult" required>
                  <Textarea id="tc-expectedResult" name="expectedResult" rows={2} required />
                </Field>
                <div>
                  <SubmitButton variant="primary" iconLeft="plus" pendingLabel="Adding…">
                    Add test case
                  </SubmitButton>
                </div>
              </form>
            </Panel>
          ) : null}
        </>
      ) : null}

      {section === 'bugs' ? (
        <>
          <Panel
            title="Bugs"
            description={
              'error' in bugs
                ? 'Reports on this project.'
                : `${bugs.meta.total} report${bugs.meta.total === 1 ? '' : 's'} on ${
                    bugsScopedToBuild ? (activeBuild?.name ?? 'this build') : 'this project'
                  }.`
            }
            actions={
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--space-2)' }}>
                {bugTriage && canTriage ? (
                  <TriageAllButton
                    projectId={project.id}
                    back={bugPageHref(bugPage)}
                    summary={bugTriage.summary}
                  />
                ) : null}
                {project.builds.length > 1 ? (
                  <>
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
                  </>
                ) : null}
              </div>
            }
            flush
          >
            <AutoRefresh
              active={canTriage && Boolean(bugTriage?.summary.running)}
              projectId={project.id}
            />
            {canTriage ? (
              <div style={{ padding: '0 var(--space-6)' }}>
                <TriageBatchProgress progress={bugTriage?.progress ?? null} />
              </div>
            ) : null}
            {canTriage && resolvedSearchParams.triageError ? (
              <p role="alert" style={{ padding: '0 var(--space-6)' }}>
                {resolvedSearchParams.triageError.slice(0, 300)}
              </p>
            ) : null}
            <div style={{ padding: 'var(--space-4) var(--space-6)' }}>
              <ProjectBugFilters
                action={`/app/admin/projects/${id}`}
                hidden={{
                  section: 'bugs',
                  buildId: resolvedSearchParams.buildId,
                  bugScope: bugsScopedToBuild ? 'build' : undefined,
                }}
                clearHref={bugQueryString({ ...NO_BUG_FILTERS })}
                values={bugFilters}
              />
            </div>
            {'error' in bugs ? (
              <div style={{ padding: 'var(--space-6)' }}>
                <Muted>
                  {bugs.error === 'forbidden'
                    ? 'Reading defects needs the bug.read permission.'
                    : 'The bugs service is unreachable. Refresh in a moment.'}
                </Muted>
              </div>
            ) : (
              <Table
                ariaLabel="Bugs on this project"
                columns={bugColumns}
                rows={bugs.items}
                rowKey={(row) => row.id}
                rowHref={(row) => bugHref(`/app/admin/bugs/${row.id}`, bugPageHref(bugPage))}
                style={bareTableStyle}
                emptyState={
                  <div style={{ padding: 'var(--space-6)' }}>
                    <Muted>
                      {projectBugsFiltered(bugFilters)
                        ? 'No bug matches these filters.'
                        : bugsScopedToBuild
                          ? 'No defect has been logged against this build yet.'
                          : 'No defect has been logged against this project yet.'}
                    </Muted>
                  </div>
                }
              />
            )}
          </Panel>
          {/*
            `bugPage` rather than `page`: this page already carries a section
            and a build in its query string, and a bare `page` would be claimed
            by whichever list read it first.
          */}
          {'error' in bugs ? null : (
            <Pagination
              page={bugs.meta.page}
              totalPages={Math.max(1, bugs.meta.totalPages)}
              total={bugs.meta.total}
              limit={bugs.meta.limit}
              hrefFor={bugPageHref}
            />
          )}
        </>
      ) : null}

      {section === 'triage' ? (
        <ProjectTriage portal="admin" projectId={project.id} params={resolvedSearchParams} />
      ) : null}

      {section === 'settings' ? (
        <>
          {triageKeys ? <TriageKeyPanel projectId={project.id} aiKeys={triageKeys} /> : null}
          {canDelete ? (
            <Panel
              title="Archive this project"
              description="The project is soft-deleted and its status set to cancelled. Bugs, materials and the roster are kept."
            >
              <form action={archiveProject} style={stackStyle}>
                <input type="hidden" name="id" value={project.id} />
                <input type="hidden" name="reference" value={project.reference} />
                <Field
                  label={`Type ${project.reference} to confirm`}
                  htmlFor="confirm"
                  hint="Nothing happens unless the reference matches."
                >
                  <Input id="confirm" name="confirm" required autoComplete="off" />
                </Field>
                <div>
                  <SubmitButton
                    variant="secondary"
                    iconLeft="alert-triangle"
                    pendingLabel="Archiving…"
                  >
                    Archive project
                  </SubmitButton>
                </div>
              </form>
            </Panel>
          ) : null}
        </>
      ) : null}

      {capabilities.canUpdate ? (
        <Modal open={newBuildModalOpen} closedHref={closedHref} title="New build">
          {/*
            Pre-filled from the build being viewed.

            "Copy this build" used to sit under Build details and do exactly
            this, so there were two ways to start a build from an existing
            one -- one that copied silently and one that asked. This is the
            one that asks, which is the one worth keeping: everything general
            about how the cycle runs (test type, targets, instructions,
            scope) carries over, and the reader can change any of it before
            it exists rather than after.

            Name, status and the window dates start fresh. They are what
            makes a build a different build, and inheriting them would only
            mean clearing them again.

            The source used to be the project's DEFAULT build, which was
            surprising anywhere except on the default build itself: making a
            variant of 1.0.5 pre-filled from "Original build".
          */}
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
                  label: `${n} out of 5`,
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
            <SubmitButton variant="primary" fullWidth pendingLabel="Saving…">
              Save rating
            </SubmitButton>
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
              <Muted>The badge catalogue is not reachable right now. Refresh in a moment.</Muted>
            )}
            <Field
              label="Note"
              htmlFor="badge-note"
              hint="Optional. Shared with the tester, so say what earned it."
            >
              <Textarea id="badge-note" name="note" rows={3} maxLength={1000} />
            </Field>
            <SubmitButton
              variant="primary"
              fullWidth
              pendingLabel="Awarding…"
              disabled={!badgeCatalogue || badgeCatalogue.length === 0}
            >
              Award badge
            </SubmitButton>
          </form>
        </Modal>
      ) : null}

      {capabilities.canUpdate && activeBuild ? (
        <Modal open={renameBuildModalOpen} closedHref={closedHref} title="Rename build">
          <form action={renameBuild} style={stackStyle}>
            {modalErrorNote}
            <input type="hidden" name="id" value={project.id} />
            <input type="hidden" name="buildId" value={activeBuild.id} />
            <input type="hidden" name="section" value={section} />
            <Field label="Name" htmlFor="rename-build-name">
              <Input
                id="rename-build-name"
                name="name"
                required
                maxLength={120}
                // After a rejected rename the typed name comes back in the
                // URL, so the dialog reopens on what was attempted rather
                // than reverting to the stored name and hiding the mistake.
                defaultValue={resolvedSearchParams.name ?? activeBuild.name}
              />
            </Field>
            <SubmitButton variant="primary" fullWidth pendingLabel="Saving…">
              Save name
            </SubmitButton>
          </form>
        </Modal>
      ) : null}
    </DetailShell>
  )
}

// ─── Local presentation helpers ──────────────────────────────────────────────
// These are page-local on purpose: none of them is general enough to earn a
// place in components/admin, and the shared shells already own the layout.

/** The roster's own filter row — sits above the table, inside the flush panel. */
const ROSTER_FILTER_STYLE = {
  display: 'flex',
  gap: 'var(--space-4)',
  alignItems: 'flex-end',
  flexWrap: 'wrap' as const,
  padding: 'var(--space-5) var(--space-6)',
  borderBottom: '1px solid var(--border-subtle)',
}

const stackStyle = {
  display: 'flex',
  flexDirection: 'column' as const,
  gap: 'var(--space-5)',
}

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

/**
 * The table already draws a border and a radius, which reads as a card inside a
 * card when it sits in a flush panel. Stripping them lets the panel own the
 * frame while the table keeps its sunken header row.
 */
const bareTableStyle = {
  border: 'none',
  borderRadius: 0,
  background: 'transparent',
}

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

/** Long free text from the customer. Their line breaks are meaningful. */
function Prose({ children }: { children: ReactNode }) {
  return (
    <span style={{ display: 'block', whiteSpace: 'pre-wrap', maxWidth: '75ch' }}>{children}</span>
  )
}

/** Renders a string array as pills, or an em dash when it is empty. */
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

/** A material points at either an uploaded file or an external link, never both. */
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
          basePath="/app/admin/download"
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

/** `2026-08-14T12:09:18.713Z` → `2026-08-14`, which is what a date input wants. */
function toDateInput(iso: string | null): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return date.toISOString().slice(0, 10)
}

/**
 * `ratingAverage` is a Prisma Decimal, which serialises to a JSON string — so
 * `toFixed` on the raw value would throw. Coerced first, every time.
 */
function formatRating(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '—'
  const score = Number(value)
  return Number.isFinite(score) ? `${score.toFixed(1)} / 5` : '—'
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  const units = ['B', 'kB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`
}
