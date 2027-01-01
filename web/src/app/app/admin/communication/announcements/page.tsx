import Link from 'next/link'
import { hasPermission, requireRole } from '@/lib/auth/session'
import { AdminListPage } from '@/components/admin/AdminListPage'
import { Badge } from '@/components/ds/core/Badge'
import { Button } from '@/components/ds/core/Button'
import { loadList, parsePage, pageHrefBuilder } from '@/lib/admin/list'
import { formatDate, personName, titleCase } from '@/lib/admin/format'
import type { TableColumn } from '@/components/ds/admin/Table'
import { CommunicationTabs } from '../tabs'

const PAGE_SIZE = 25
/**
 * This list's own path — NOT `/app/admin/communication`.
 *
 * `pageHrefBuilder` builds the pagination links from this, so pointing it at
 * the module root meant "next page" of the announcements list navigated out of
 * announcements entirely, landing on whatever the module's landing page
 * happened to be.
 */
const BASE = '/app/admin/communication/announcements'

interface AnnouncementRow {
  id: string
  title: string
  body: string
  audience: string
  projectId: string | null
  project: { id: string; reference: string; title: string } | null
  publishedAt: string | null
  expiresAt: string | null
  author: { id: string; firstName: string | null; lastName: string | null } | null
}

/** Audience is not a status, so it gets its own tone map rather than reusing one. */
const AUDIENCE_TONE: Record<string, 'neutral' | 'brand' | 'info' | 'accent'> = {
  ALL: 'brand',
  CUSTOMERS: 'info',
  TESTERS: 'accent',
  ADMINS: 'neutral',
}

/**
 * `/app/admin/communication` — platform announcements.
 *
 * The API's communication module covers two things: announcements (one author,
 * many readers) and message threads (many participants, scoped by membership).
 * This page is the announcements half, because that is the one an admin *sends*
 * — threads are a reply surface and want a different layout, so they will get
 * their own page rather than a second table here.
 *
 * A row with no `publishedAt` is a draft. It shows as "Draft" rather than as an
 * empty date cell, because an unpublished announcement looks identical to a
 * published one otherwise, and sending is the irreversible bit.
 */
export default async function CommunicationPage({
  searchParams,
}: {
  searchParams: Promise<{ page?: string; deleted?: string }>
}) {
  const viewer = await requireRole(['ADMIN', 'SUB_ADMIN'])
  // Composing and the detail page (edit, publish, delete) need announcement.write;
  // without it both bounced to the dashboard.
  const canWrite = hasPermission(viewer, 'announcement.write')

  const params = await searchParams
  const page = parsePage(params.page)

  // The announcements endpoint takes pagination only — no filter params, so
  // passing any would earn a 422 from the strict query schema.
  const result = await loadList<AnnouncementRow>('communication/announcements', {
    page,
    limit: PAGE_SIZE,
  })

  const columns: readonly TableColumn<AnnouncementRow>[] = [
    {
      key: 'title',
      header: 'Announcement',
      render: (row) => row.title,
      renderSecondary: (row) =>
        row.body.length > 110 ? `${row.body.slice(0, 110).trimEnd()}…` : row.body,
    },
    {
      key: 'audience',
      header: 'Audience',
      render: (row) => (
        <Badge tone={AUDIENCE_TONE[row.audience] ?? 'neutral'} uppercase={false}>
          {titleCase(row.audience)}
        </Badge>
      ),
    },
    {
      key: 'scope',
      header: 'Scope',
      // Links to the project, i.e. a different record than the row link.
      interactive: true,
      render: (row) =>
        row.project ? (
          <Link href={`/app/admin/projects/${row.project.id}`}>{row.project.reference}</Link>
        ) : (
          <span style={{ color: 'var(--text-muted)' }}>Platform-wide</span>
        ),
    },
    {
      key: 'author',
      header: 'Author',
      render: (row) => personName(row.author),
    },
    {
      key: 'published',
      header: 'Published',
      align: 'right',
      render: (row) =>
        row.publishedAt ? (
          formatDate(row.publishedAt)
        ) : (
          <Badge tone="warning" uppercase={false}>
            Draft
          </Badge>
        ),
    },
    {
      key: 'expires',
      header: 'Expires',
      align: 'right',
      render: (row) => formatDate(row.expiresAt),
    },
  ]

  return (
    <AdminListPage
      eyebrow="Operations"
      title="Announcements"
      description="Announcements published to the platform, and who each one reaches. An announcement with no publish date is still a draft."
      crumbs={[
        { label: 'Communication', href: '/app/admin/communication' },
        { label: 'Announcements' },
      ]}
      result={result}
      columns={columns}
      rowKey={(row) => row.id}
      rowHref={canWrite ? (row) => `/app/admin/communication/announcements/${row.id}` : undefined}
      hrefFor={pageHrefBuilder(BASE, {})}
      permission="announcement.write"
      emptyIcon="message-square"
      emptyTitle="No announcements yet"
      emptyDescription="Publish one to tell customers or testers about a release, a maintenance window, or a policy change."
      tabs={<CommunicationTabs active="announcements" />}
      toolbar={
        /* The cross-links that used to live here — broadcast, threads,
           templates — are the section tabs above now. What stays is the one
           action that belongs to this list rather than to the module. */
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
          {params.deleted ? (
            <p
              role="status"
              style={{
                margin: 0,
                padding: 'var(--space-4) var(--space-5)',
                borderRadius: 'var(--radius-card)',
                background: 'var(--status-success-bg)',
                color: 'var(--status-success-fg)',
              }}
            >
              Announcement deleted.
            </p>
          ) : null}
          <div style={{ display: 'flex', gap: 'var(--space-3)', flexWrap: 'wrap' }}>
            {canWrite ? (
              <Button
                href="/app/admin/communication/announcements/new"
                variant="primary"
                iconLeft="plus"
              >
                Compose announcement
              </Button>
            ) : null}
          </div>
        </div>
      }
    />
  )
}
