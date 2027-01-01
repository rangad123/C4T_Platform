import { DetailShell } from '@/components/admin/DetailShell'
import {
  BugTrackerConnectionPanel,
  BugTrackerNotices,
  type BugTrackerConnection,
} from '@/components/bug-tracker/BugTracker'
import { serverFetch, serverFetchOrNull } from '@/lib/api/server'
import { requireRole } from '@/lib/auth/session'

const ROOT = { label: 'Customer', href: '/app/customer' }
const PATH = '/app/customer/organisation/bug-tracker'

/**
 * `/app/customer/organisation/bug-tracker` — the organisation's Jira
 * connection. Owners manage it; other members are told who can.
 */
export default async function CustomerBugTrackerPage({
  searchParams,
}: {
  searchParams: Promise<{ notice?: string; error?: string }>
}) {
  await requireRole(['CUSTOMER'])
  const { notice, error } = await searchParams
  const mine =
    await serverFetchOrNull<readonly { id: string; name: string; orgRole: string }[]>(
      'organisations/mine',
    )
  const organisation = mine?.[0]
  const isOwner = organisation?.orgRole === 'OWNER'
  /**
   * `null` from the API means "not connected", so a failed read is kept apart
   * as `undefined`: it used to throw, and the owner got the crash screen.
   */
  let connection: BugTrackerConnection | null | undefined = null
  if (organisation && isOwner) {
    try {
      connection = await serverFetch<BugTrackerConnection | null>(
        `bug-tracker/organisations/${organisation.id}`,
      )
    } catch {
      connection = undefined
    }
  }

  return (
    <DetailShell
      root={ROOT}
      crumbs={[
        { label: 'Organisation', href: '/app/customer/organisation' },
        { label: 'Bug tracker' },
      ]}
      eyebrow="Account"
      title="Bug tracker"
      subtitle="Send bugs from Crowd4Test to your own Jira project."
    >
      <BugTrackerNotices notice={notice} error={error} />
      {!organisation ? (
        <p style={{ color: 'var(--text-secondary)' }}>
          {mine === null
            ? 'Your organisation could not be loaded. Refresh in a moment.'
            : 'You are not attached to an organisation yet.'}
        </p>
      ) : isOwner && connection === undefined ? (
        <p style={{ color: 'var(--text-secondary)' }}>
          Your Jira connection could not be loaded. Refresh in a moment.
        </p>
      ) : isOwner ? (
        <BugTrackerConnectionPanel
          orgId={organisation.id}
          back={PATH}
          connection={connection ?? null}
        />
      ) : (
        <p style={{ color: 'var(--text-secondary)' }}>
          Only an owner of {organisation.name} can connect Jira. Once it is connected, you can
          export bugs from each bug page.
        </p>
      )}
    </DetailShell>
  )
}
