import { notFound } from 'next/navigation'
import { requireRole } from '@/lib/auth/session'
import { serverFetch, serverFetchOrNull } from '@/lib/api/server'
import { ApiError } from '@/lib/api/types'
import { DetailShell } from '@/components/admin/DetailShell'
import { SectionTabs, resolveSection } from '@/components/admin/SectionTabs'
import { Panel } from '@/components/admin/Panel'
import { DescriptionList } from '@/components/admin/DescriptionList'
import { Avatar } from '@/components/admin/Avatar'
import { CountryLabel } from '@/components/admin/CountryFlag'
import { StatusBadge } from '@/components/admin/StatusBadge'
import { Modal } from '@/components/admin/Modal'
import { Notice, type NoticeCopy } from '@/components/admin/Notice'
import { Table, type TableColumn } from '@/components/ds/admin/Table'
import { Badge } from '@/components/ds/core/Badge'
import { Button } from '@/components/ds/core/Button'
import { SubmitButton } from '@/components/ds/core/SubmitButton'
import { Field } from '@/components/ds/forms/Field'
import { Select } from '@/components/ds/forms/Select'
import { Textarea } from '@/components/ds/forms/Textarea'
import { formatDate } from '@/lib/admin/format'
import { rateTesterAction } from './actions'

/**
 * Assignments that can be rated, matching `assertWorkedTogether` on the API.
 * Anything earlier than this is an invitation, not work.
 */
const RATEABLE_STATUSES = new Set(['ACCEPTED', 'ACTIVE', 'COMPLETED'])

/** Wording for each score, so the number is not the only cue. */
const SCORE_LABEL: Record<number, string> = {
  5: 'Excellent',
  4: 'Good',
  3: 'Adequate',
  2: 'Below par',
  1: 'Poor',
}

const ROOT = { label: 'Customer', href: '/app/customer' }
const LIST_PATH = '/app/customer/crowdtesters'

/**
 * The same four sections, and the same names, the admin tester page uses.
 *
 * This page was one long column of six panels. That reads fine for a tester
 * with two devices and one engagement, and stops reading at all for a busy
 * one — the work history grows without bound, so devices and browsers end up
 * far below the fold of a page that gave no hint they were there.
 *
 * "Assets" rather than "Devices" for the same reason it was renamed
 * admin-side: the tab holds both halves of what a tester can test on.
 */
const SECTIONS = [
  { value: 'profile', label: 'Profile', icon: 'user-check' },
  { value: 'assets', label: 'Assets', icon: 'smartphone' },
  { value: 'skills', label: 'Skills', icon: 'briefcase' },
  { value: 'work', label: 'Work history', icon: 'clipboard-check' },
] as const

/** Same shape `discoverTesters` returns, one row instead of a page. */
interface TesterProfileDetail {
  id: string
  displayName: string
  avatarFileId: string | null
  headline: string | null
  bio: string | null
  profession: string | null
  city: string | null
  countryCode: string | null
  ratingAverage: string | null
  ratingCount: number
  bugsAcceptedCount: number
  projectsCompletedCount: number
  experienceYears: number | null
  skills: readonly { id: string; name: string; slug: string }[]
  devices: readonly string[]
  browsers: readonly string[]
}

/**
 * One engagement of this tester ON THE VIEWER'S OWN PROJECTS.
 *
 * The API scopes this to the caller's organisation, so it can never name
 * another customer's work — see `getTesterEngagementsForOrganisation`.
 */
interface TesterEngagement {
  status: string
  invitedAt: string
  respondedAt: string | null
  completedAt: string | null
  project: { id: string; reference: string; title: string }
  build: { id: string; name: string; testType: string | null } | null
  bugsReported: number
  /** The rating subject is the person behind the profile. */
  testerUserId: string
  alreadyRated: boolean
}

const NOTICES: Record<string, NoticeCopy> = {
  'rating-saved': { tone: 'success', message: 'Thanks — your rating has been recorded.' },
  'rating-duplicate': {
    tone: 'warning',
    message: 'You have already rated this tester on that project.',
  },
  'rating-not-worked-together': {
    tone: 'warning',
    message: 'You can only rate a tester on a project they actually worked on for you.',
  },
  'rating-needs-project': {
    tone: 'warning',
    message: 'Choose which piece of work you are rating.',
  },
  'rating-invalid': { tone: 'warning', message: 'Give a score between 1 and 5.' },
  'rating-forbidden': { tone: 'error', message: 'You are not allowed to rate this tester.' },
  'rating-failed': {
    tone: 'error',
    message: 'That rating could not be saved. Try again in a moment.',
  },
}

function formatRating(raw: string | null): string | null {
  if (raw == null) return null
  const value = Number(raw)
  return Number.isFinite(value) ? value.toFixed(1) : null
}

function Muted({ children }: { children: string }) {
  return (
    <span style={{ color: 'var(--text-muted)', fontSize: 'var(--type-body-sm-size)' }}>
      {children}
    </span>
  )
}

/**
 * `/app/customer/crowdtesters/[id]` — one tester's public profile, reached by
 * clicking their card on the crowd browser. Read-only: a customer views this
 * to judge capability, there is nothing here to edit.
 */
export default async function CrowdtesterProfilePage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams: Promise<{ notice?: string; rate?: string; section?: string }>
}) {
  await requireRole(['CUSTOMER'])
  const { id } = await params
  const { notice, rate, section: rawSection } = await searchParams
  const section = resolveSection(SECTIONS, rawSection)

  let tester: TesterProfileDetail | null = null
  try {
    tester = await serverFetch<TesterProfileDetail>(`testers/discover/${id}`)
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) notFound()
    throw error
  }

  // Optional: a profile is still worth showing if the history fails to load.
  const engagementsRead = await serverFetchOrNull<readonly TesterEngagement[]>(
    `testers/discover/${id}/engagements`,
  )
  const engagements = engagementsRead ?? []

  const rating = formatRating(tester.ratingAverage)

  const engagementColumns: readonly TableColumn<TesterEngagement>[] = [
    {
      key: 'project',
      header: 'Project',
      render: (row) => row.project.title,
      renderSecondary: (row) =>
        row.build ? `${row.project.reference} · ${row.build.name}` : row.project.reference,
    },
    {
      key: 'testType',
      header: 'Testing',
      render: (row) => row.build?.testType ?? '—',
    },
    {
      key: 'status',
      header: 'Standing',
      render: (row) => <StatusBadge status={row.status} />,
    },
    {
      key: 'bugs',
      header: 'Bugs filed',
      align: 'right',
      render: (row) => String(row.bugsReported),
    },
    {
      key: 'dates',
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
     * Rating belongs to a piece of work, not to a person in the abstract —
     * which is why the control lives on the engagement rather than at the
     * top of the profile.
     *
     * Two states suppress the button, both mirroring rules the API enforces
     * anyway. Work already rated says so, because one author rates one
     * subject once per project. And an invitation that was never taken up
     * cannot be rated at all: `assertWorkedTogether` requires the assignment
     * to have reached ACTIVE or COMPLETED, so offering it on an INVITED row
     * would be a button whose only possible outcome is a refusal.
     *
     * `interactive` keeps this cell out of the row's own link.
     */
    {
      key: 'rate',
      header: '',
      align: 'right',
      interactive: true,
      render: (row) =>
        row.alreadyRated ? (
          <span style={{ color: 'var(--text-muted)', fontSize: 'var(--type-body-sm-size)' }}>
            Rated
          </span>
        ) : RATEABLE_STATUSES.has(row.status) ? (
          <Button
            href={`${LIST_PATH}/${id}?section=work&rate=${row.project.id}`}
            variant="ghost"
            size="sm"
            iconLeft="star"
          >
            Rate
          </Button>
        ) : null,
    },
  ]

  // The engagement the rating dialog is open for, if any.
  const ratingTarget = rate ? engagements.find((e) => e.project.id === rate) : undefined

  return (
    <DetailShell
      root={ROOT}
      crumbs={[{ label: 'Crowdtesters', href: LIST_PATH }, { label: tester.displayName }]}
      eyebrow="Delivery"
      title={tester.displayName}
      subtitle={tester.profession ?? tester.headline ?? undefined}
      tabs={<SectionTabs basePath={`${LIST_PATH}/${id}`} tabs={SECTIONS} active={section} />}
    >
      {section === 'profile' ? (
        <Panel title="Overview">
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 'var(--space-4)',
              marginBottom: 'var(--space-5)',
            }}
          >
            <Avatar name={tester.displayName} fileId={tester.avatarFileId} size="lg" />
            <div>
              <div className="c4t-heading-md">{tester.displayName}</div>
              {tester.headline ? (
                <p style={{ margin: 0, color: 'var(--text-secondary)' }}>{tester.headline}</p>
              ) : null}
            </div>
          </div>
          <DescriptionList
            items={[
              { label: 'Profession', value: tester.profession ?? '—' },
              { label: 'City', value: tester.city ?? '—' },
              {
                label: 'Country',
                value: tester.countryCode ? (
                  <CountryLabel countryCode={tester.countryCode} size={14} />
                ) : (
                  '—'
                ),
              },
              {
                label: 'Rating',
                value: rating ? `${rating} (${tester.ratingCount})` : 'Not yet rated',
              },
              {
                label: 'Experience',
                value: tester.experienceYears != null ? `${tester.experienceYears} years` : '—',
              },
              { label: 'Bugs accepted', value: String(tester.bugsAcceptedCount) },
              { label: 'Projects completed', value: String(tester.projectsCompletedCount) },
            ]}
          />
        </Panel>
      ) : null}

      {/*
       * Work history, scoped to this customer's own projects.
       *
       * Deliberately not this tester's full platform history: a project title
       * names a client and what they were building, so listing everything
       * would leak one customer's roadmap to another just because they hired
       * the same tester. The question worth answering — "have they worked
       * with US, and how did it go" — needs no one else's data.
       */}
      {/* Notice belongs to no one tab — a save can be reported from any of them. */}
      <Notice code={notice} notices={NOTICES} />

      {section === 'work' && ratingTarget ? (
        <Modal
          open
          closedHref={`${LIST_PATH}/${id}?section=work`}
          title={`Rate ${tester.displayName}`}
        >
          <form
            action={rateTesterAction}
            style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-5)' }}
          >
            <input type="hidden" name="testerProfileId" value={id} />
            <input type="hidden" name="subjectUserId" value={ratingTarget.testerUserId} />
            <input type="hidden" name="projectId" value={ratingTarget.project.id} />

            <p style={{ margin: 0, color: 'var(--text-secondary)' }}>
              For their work on {ratingTarget.project.reference} · {ratingTarget.project.title}.
            </p>

            <Field label="Score" htmlFor="score" required hint="1 is poor, 5 is excellent.">
              <Select
                id="score"
                name="score"
                required
                defaultValue="5"
                options={[5, 4, 3, 2, 1].map((n) => ({
                  value: String(n),
                  label: `${n} — ${SCORE_LABEL[n]}`,
                }))}
              />
            </Field>
            <Field label="Comment" htmlFor="comment" hint="Optional. Shared with the tester.">
              <Textarea id="comment" name="comment" rows={4} maxLength={2000} />
            </Field>
            <div>
              <SubmitButton variant="primary" pendingLabel="Saving…">
                Submit rating
              </SubmitButton>
            </div>
          </form>
        </Modal>
      ) : null}

      {section === 'work' ? (
        <Panel
          title="Work history"
          description="What this tester has done on your projects."
          flush={engagements.length > 0}
        >
          {engagementsRead === null ? (
            <Muted>Their work history could not be loaded. Refresh in a moment.</Muted>
          ) : engagements.length === 0 ? (
            <Muted>This tester has not worked on any of your projects yet.</Muted>
          ) : (
            <Table
              columns={engagementColumns}
              rows={[...engagements]}
              rowKey={(row) => `${row.project.id}:${row.build?.id ?? 'none'}`}
              rowHref={(row) => `/app/customer/projects/${row.project.id}`}
            />
          )}
        </Panel>
      ) : null}

      {section === 'profile' && tester.bio ? (
        <Panel title="About">
          <p style={{ margin: 0, whiteSpace: 'pre-wrap', color: 'var(--text-secondary)' }}>
            {tester.bio}
          </p>
        </Panel>
      ) : null}

      {section === 'skills' ? (
        <Panel title="Skills">
          {tester.skills.length > 0 ? (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--space-2)' }}>
              {tester.skills.map((skill) => (
                <Badge key={skill.id} tone="neutral" uppercase={false}>
                  {skill.name}
                </Badge>
              ))}
            </div>
          ) : (
            <Muted>No skills listed.</Muted>
          )}
        </Panel>
      ) : null}

      {section === 'assets' ? (
        <Panel title="Devices">
          {tester.devices.length > 0 ? (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--space-2)' }}>
              {tester.devices.map((device) => (
                <Badge key={device} tone="neutral" uppercase={false}>
                  {device}
                </Badge>
              ))}
            </div>
          ) : (
            <Muted>No devices listed.</Muted>
          )}
        </Panel>
      ) : null}

      {section === 'assets' ? (
        <Panel title="Browsers">
          {tester.browsers.length > 0 ? (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--space-2)' }}>
              {tester.browsers.map((browser) => (
                <Badge key={browser} tone="neutral" uppercase={false}>
                  {browser}
                </Badge>
              ))}
            </div>
          ) : (
            <Muted>No browsers listed.</Muted>
          )}
        </Panel>
      ) : null}
    </DetailShell>
  )
}
