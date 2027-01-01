import Link from 'next/link'
import { requireRole } from '@/lib/auth/session'
import { serverFetchOrNull } from '@/lib/api/server'
import { Topbar } from '@/components/admin/shell/Topbar'
import { KpiCard } from '@/components/admin/KpiCard'
import { Panel } from '@/components/admin/Panel'
import { DescriptionList } from '@/components/admin/DescriptionList'
import { StatusBadge } from '@/components/admin/StatusBadge'
import { Avatar } from '@/components/admin/Avatar'
import { Button } from '@/components/ds/core/Button'
import { EmptyState } from '@/components/ds/admin/EmptyState'
import { formatDate } from '@/lib/admin/format'
import { isSuspended, SUSPENDED_NOTICE } from '@/lib/suspended-organisation'
import { Notice, type NoticeCopy } from '@/components/admin/Notice'
import { SubmitButton } from '@/components/ds/core/SubmitButton'
import { resendVerificationEmail } from './profile/actions'

const ROOT = { label: 'Customer', href: '/app/customer' }

interface ProjectRow {
  id: string
  reference: string
  title: string
  status: string
  /** Set by the project wizard; drawn on the card when present. */
  logoFileId: string | null
  startDate: string | null
  endDate: string | null
  updatedAt: string
  _count?: { bugs: number; assignments: number }
}

/** `GET /stats/customer`: exact counts across the customer's organisations. */
interface CustomerStats {
  projects: Record<string, number>
  openBugs: number
  openCriticalBugs: number
}

interface MyOrganisation {
  id: string
  name: string
  status: string
}

/**
 * One plain-English line summarising where things stand — critical bugs
 * outrank a plain open-bug count, which outranks a calm "nothing open" line.
 */
function buildNarrative(
  criticalOpenCount: number,
  openBugCount: number,
  inProgressCount: number,
): string {
  const projectPhrase = `${inProgressCount} project${inProgressCount === 1 ? '' : 's'} in progress`
  if (criticalOpenCount > 0) {
    return `${criticalOpenCount} critical bug${criticalOpenCount === 1 ? '' : 's'} open across ${projectPhrase}.`
  }
  if (openBugCount > 0) {
    return `${openBugCount} open bug${openBugCount === 1 ? '' : 's'}, none critical, across ${projectPhrase}.`
  }
  return `No open bugs right now, across ${projectPhrase}.`
}

/**
 * `/app/customer` — the customer landing.
 *
 * The counts come from `GET /stats/customer`, which counts in the database.
 * They used to be counted here from one 100-row page of `GET /projects` and
 * `GET /bugs`, so a customer with more than 100 bugs saw too few. The recent
 * projects are the six most recently touched, read as such.
 *
 * Deliberately no financial KPI: the only per-caller money endpoint,
 * `transactions/summary/mine`, is a TESTER earnings aggregate
 * (`counterpartyId: caller`, earnings/payouts only) — wrong for a customer,
 * and would silently read ₹0 regardless of reality. Customers are not shown
 * transactions: the ledger names the testers who were paid.
 */
/**
 * A Google sign-in that found an existing account of a different kind. One
 * email is one account, so the role chosen at sign-up cannot override the
 * role that account already has — said here rather than left to guess.
 */
const NOTICES: Record<string, NoticeCopy> = {
  ...SUSPENDED_NOTICE,
  /** Sent by `/app/ai-studio` to an account without the `ai_studio.access` grant. */
  'ai-studio-no-access': {
    tone: 'warning',
    message: "You don't have access to AI Studio. Ask your Crowd4Test administrator.",
  },
  'google-existing-account': {
    tone: 'info',
    message:
      'You already had an account with that Google address, so we signed you into it rather than making a second one.',
  },
}

export default async function CustomerDashboardPage({
  searchParams,
}: {
  searchParams: Promise<{ notice?: string }>
}) {
  const { notice } = await searchParams
  const user = await requireRole(['CUSTOMER'])

  const [projects, stats, organisations] = await Promise.all([
    // Most recently touched first — six is what fits without scrolling.
    serverFetchOrNull<ProjectRow[]>('projects?limit=6&sort=updatedAt&order=desc'),
    serverFetchOrNull<CustomerStats>('stats/customer'),
    serverFetchOrNull<readonly MyOrganisation[]>('organisations/mine'),
  ])

  const recentProjects = projects ?? []
  const organisation = organisations?.[0]
  const suspended = isSuspended(organisation)

  const projectCount = Object.values(stats?.projects ?? {}).reduce((sum, n) => sum + n, 0)
  const inProgressCount = stats?.projects.IN_PROGRESS ?? 0
  const openBugCount = stats?.openBugs ?? 0
  const criticalOpenCount = stats?.openCriticalBugs ?? 0
  // A failed read is not a calm "no open bugs": say it failed, and show no number.
  const narrative =
    stats === null
      ? 'Your projects and bugs could not be loaded. Refresh in a moment.'
      : buildNarrative(criticalOpenCount, openBugCount, inProgressCount)
  const count = (n: number) => (stats === null ? '—' : n)

  return (
    <>
      <Topbar root={ROOT} crumbs={[{ label: 'Dashboard' }]} />
      <main
        id="main"
        style={{
          padding: 'var(--space-9)',
          maxWidth: 1200,
          display: 'flex',
          flexDirection: 'column',
          gap: 'var(--space-8)',
        }}
      >
        <Notice code={notice ?? (suspended ? 'org-suspended' : undefined)} notices={NOTICES} />

        {/* Where a new sign-up lands, so the one step left is said here and
            not only on the profile page. */}
        {!user.emailVerified ? (
          <Panel
            title="Verify your email"
            description={`We sent a link to ${user.email}. Verify it before you create a project or invite your team.`}
          >
            <form action={resendVerificationEmail}>
              <input type="hidden" name="email" value={user.email} />
              <SubmitButton variant="primary" iconLeft="mail" pendingLabel="Sending…">
                Resend verification email
              </SubmitButton>
            </form>
          </Panel>
        ) : null}

        <header>
          <p
            className="c4t-eyebrow"
            style={{ color: 'var(--text-muted)', marginBottom: 'var(--space-3)' }}
          >
            Customer
          </p>
          <h1 className="c4t-display-md" style={{ marginBottom: 'var(--space-2)' }}>
            Welcome back{user.firstName ? `, ${user.firstName}` : ''}
          </h1>
          <p style={{ margin: 0, color: 'var(--text-secondary)', maxWidth: 640 }}>
            A glimpse of your projects and bugs — every number links through to the filtered list
            behind it.
          </p>
          <p
            style={{
              margin: 'var(--space-3) 0 0',
              color: 'var(--text-primary)',
              fontWeight: 'var(--fw-medium)',
              maxWidth: 640,
            }}
          >
            {narrative}
          </p>
        </header>

        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
            gap: 'var(--space-5)',
          }}
        >
          <KpiCard
            icon="briefcase"
            label="Projects"
            value={count(projectCount)}
            href="/app/customer/projects"
          />
          <KpiCard
            icon="clock"
            label="In progress"
            value={count(inProgressCount)}
            href="/app/customer/projects?status=IN_PROGRESS"
          />
          <KpiCard
            icon="clipboard-check"
            label="Open bugs"
            value={count(openBugCount)}
            href="/app/customer/bugs?status=OPEN"
          />
          <KpiCard
            icon="alert-triangle"
            label="Critical bugs"
            value={count(criticalOpenCount)}
            href="/app/customer/bugs?status=OPEN&severity=CRITICAL"
          />
        </div>

        {/* ── Recent projects (§3) ─────────────────────────────────────
            The reference's landing card: logo, name, status, and a way in.
            Sorted by most recently touched rather than newest, so a project
            being worked on now stays at the front. */}
        <section style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-5)' }}>
          <div
            style={{
              display: 'flex',
              alignItems: 'baseline',
              justifyContent: 'space-between',
              gap: 'var(--space-4)',
              flexWrap: 'wrap',
            }}
          >
            <h2 className="c4t-heading-sm" style={{ margin: 0 }}>
              Recent projects
            </h2>
            <Button href="/app/customer/projects" variant="ghost" size="sm" iconRight="arrow-right">
              All projects
            </Button>
          </div>

          {projects === null ? (
            <EmptyState
              icon="alert-triangle"
              title="Your projects could not be loaded"
              description="Refresh in a moment."
            />
          ) : recentProjects.length === 0 ? (
            <EmptyState
              icon="briefcase"
              title="No projects yet"
              description={
                suspended ? undefined : 'Set up your first test and it will appear here.'
              }
              action={
                suspended ? undefined : (
                  <Button href="/app/customer/projects/new" variant="primary" iconLeft="plus">
                    Set up a test
                  </Button>
                )
              }
            />
          ) : (
            <ul
              style={{
                listStyle: 'none',
                margin: 0,
                padding: 0,
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))',
                gap: 'var(--space-4)',
              }}
            >
              {recentProjects.map((project) => (
                <li key={project.id} style={{ display: 'flex' }}>
                  <Link
                    href={`/app/customer/projects/${project.id}`}
                    className="c4t-card-hover"
                    style={{
                      display: 'flex',
                      flex: 1,
                      flexDirection: 'column',
                      gap: 'var(--space-3)',
                      padding: 'var(--space-5)',
                      border: '1px solid var(--border-default)',
                      borderRadius: 'var(--radius-card)',
                      background: 'var(--surface-canvas)',
                      textDecoration: 'none',
                      color: 'inherit',
                      transition: 'var(--transition-surface)',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-3)' }}>
                      {/* Falls back to initials of the project title when no
                          logo was uploaded, rather than a broken image box. */}
                      <Avatar name={project.title} fileId={project.logoFileId} size="md" />
                      <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
                        <span
                          style={{
                            fontWeight: 'var(--fw-semibold)',
                            color: 'var(--text-primary)',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {project.title}
                        </span>
                        <span
                          style={{
                            fontSize: 'var(--type-caption-size)',
                            color: 'var(--text-muted)',
                          }}
                        >
                          {project.reference}
                        </span>
                      </div>
                    </div>

                    <StatusBadge status={project.status} />

                    <span
                      style={{
                        marginTop: 'auto',
                        fontSize: 'var(--type-caption-size)',
                        color: 'var(--text-muted)',
                      }}
                    >
                      {project._count
                        ? `${project._count.bugs} bug${project._count.bugs === 1 ? '' : 's'} · `
                        : ''}
                      updated {formatDate(project.updatedAt)}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </section>

        {organisation ? (
          <Panel title="Your organisation">
            <DescriptionList
              items={[
                { label: 'Name', value: organisation.name },
                { label: 'Status', value: organisation.status },
              ]}
            />
          </Panel>
        ) : null}
      </main>
    </>
  )
}
