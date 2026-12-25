import { hasPermission, requireRole } from '@/lib/auth/session'
import { DetailShell } from '@/components/admin/DetailShell'
import { Modal } from '@/components/admin/Modal'
import { ConfirmSubmit } from '@/components/admin/ConfirmSubmit'
import { serverFetchOrNull } from '@/lib/api/server'
import { Panel } from '@/components/admin/Panel'
import { Card, CardGrid } from '@/components/admin/Card'
import { Button } from '@/components/ds/core/Button'
import { SubmitButton } from '@/components/ds/core/SubmitButton'
import { Field } from '@/components/ds/forms/Field'
import { Input } from '@/components/ds/forms/Input'
import { Textarea } from '@/components/ds/forms/Textarea'
import { TrackedForm } from '@/components/ds/forms/TrackedForm'
import { EmptyState } from '@/components/ds/admin/EmptyState'
import { formatDate, personName } from '@/lib/admin/format'
import { createTemplateAction, updateTemplateAction, deleteTemplateAction } from './actions'
import { CommunicationTabs } from '../tabs'

interface TemplateRow {
  id: string
  name: string
  subject: string | null
  body: string
  createdAt: string
  createdBy: { id: string; firstName: string | null; lastName: string | null } | null
}

const BASE = '/app/admin/communication/templates'

const ERROR_MESSAGES: Record<string, string> = {
  duplicate: 'A template with that name already exists — pick a different name.',
  missing: 'That template no longer exists — someone may have deleted it.',
  denied: 'Your session is no longer valid. Sign in again.',
  forbidden: 'You do not have permission to change templates.',
  failed: 'Could not save the template. Try again.',
}

/**
 * `/app/admin/communication/templates` — reusable message text.
 *
 * No pagination: the API returns every template in one call, which both
 * consuming composers (announcements, broadcast) need anyway to populate a
 * `<select>` without a second round trip. The list here stays flat for the
 * same reason — template counts in practice are a handful to a few dozen,
 * not thousands.
 */
export default async function TemplatesPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; edit?: string; name?: string; subject?: string }>
}) {
  const viewer = await requireRole(['ADMIN', 'SUB_ADMIN'])
  // Reading needs only the admin side; every change needs `communication.write`.
  // A sub-admin without it was offered every form, and each one was refused.
  const canWrite = hasPermission(viewer, 'communication.write')

  const params = await searchParams
  const errorMessage = params.error ? (ERROR_MESSAGES[params.error] ?? ERROR_MESSAGES.failed) : null

  const templates = await serverFetchOrNull<readonly TemplateRow[]>('communication/templates')

  /*
    The modal is URL-driven (`?edit=<id>`), the same mechanism the blog
    categories and build-rename modals use: opening is a navigation, and a
    successful save redirects to a URL without `edit`, which is what closes
    it. An `edit` naming a template that no longer exists simply resolves to
    nothing and the modal stays shut.
  */
  const editing = canWrite && params.edit ? templates?.find((t) => t.id === params.edit) : undefined

  /*
    `DetailShell`, not a hand-rolled <header>.

    This page used to build its own eyebrow, h1 and description, which looked
    close enough in isolation but rendered NO BREADCRUMBS — so Templates was
    the one tab under Communication with no trail back to it, while the
    landing page and Announcements (AdminListPage) and Compose and the message
    detail (DetailShell) all had one. Reported as "the UI is different here",
    and it was: same words, different furniture.
  */
  return (
    <DetailShell
      root={{ label: 'Admin', href: '/app/admin' }}
      crumbs={[
        { label: 'Communication', href: '/app/admin/communication' },
        { label: 'Templates' },
      ]}
      eyebrow="Operations"
      title="Message templates"
      subtitle="Reusable subject and body pairs. Once created, a template shows up as an “Insert a template” option on both the announcement composer and the tester-broadcast composer — picking one fills in the message; it does not lock the fields, so the sender can still edit before sending."
    >
      <CommunicationTabs active="templates" />

      {canWrite ? (
        <Panel title="New template">
          {errorMessage && !editing ? (
            <p
              role="alert"
              style={{
                margin: '0 0 var(--space-5)',
                padding: 'var(--space-3) var(--space-4)',
                borderRadius: 'var(--radius-input)',
                background: 'var(--status-error-bg)',
                color: 'var(--status-error-fg)',
                fontSize: 'var(--type-body-sm-size)',
              }}
            >
              {errorMessage}
            </p>
          ) : null}
          <TrackedForm
            action={createTemplateAction}
            keepInputOnRefusal
            style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-5)' }}
          >
            <Field
              label="Name"
              htmlFor="name"
              required
              hint="Shown in the template picker — keep it short and specific."
            >
              <Input
                id="name"
                name="name"
                required
                maxLength={120}
                placeholder="Profile Update Request"
              />
            </Field>
            <Field
              label="Subject"
              htmlFor="subject"
              hint="Optional. Only announcements use a subject line as such — broadcasts use it too, if present."
            >
              <Input id="subject" name="subject" maxLength={200} />
            </Field>
            <Field label="Body" htmlFor="body" required>
              <Textarea id="body" name="body" rows={6} required maxLength={10000} />
            </Field>
            <div>
              <SubmitButton variant="primary" iconLeft="plus" pendingLabel="Saving template…">
                Save template
              </SubmitButton>
            </div>
          </TrackedForm>
        </Panel>
      ) : (
        <p
          style={{
            margin: 0,
            color: 'var(--text-secondary)',
            fontSize: 'var(--type-body-sm-size)',
          }}
        >
          You can read these templates. Adding, editing or deleting one needs the
          communication.write permission.
        </p>
      )}

      <Panel
        title="Existing templates"
        description={templates ? `${templates.length} saved.` : undefined}
      >
        {templates === null ? (
          <EmptyState
            icon="alert-triangle"
            title="Templates could not be loaded"
            description="Refresh in a moment."
          />
        ) : templates.length === 0 ? (
          <EmptyState
            icon="file-text"
            title="No templates yet"
            description="Save one above and it becomes available in the announcement and broadcast composers."
          />
        ) : (
          /* Templates are peers, and each is short — a grid fits three or four
             across where a stack showed one per screenful. */
          <CardGrid min={320}>
            {templates.map((t) => (
              <Card
                key={t.id}
                title={t.name}
                meta={t.subject ? `Subject: ${t.subject}` : undefined}
                actions={
                  canWrite ? (
                    <span style={{ display: 'inline-flex', gap: 'var(--space-2)' }}>
                      <Button
                        href={`${BASE}?edit=${t.id}`}
                        variant="ghost"
                        size="sm"
                        iconLeft="pencil"
                      >
                        Edit
                      </Button>
                      {/*
                      Arm-then-confirm, where this used to be a bare Delete
                      button that fired on the first click. A template is
                      shared text other people rely on, and deleting one also
                      detaches it from every broadcast that recorded using it.
                    */}
                      <form action={deleteTemplateAction}>
                        <input type="hidden" name="id" value={t.id} />
                        <ConfirmSubmit
                          question={`Delete the template “${t.name}”?`}
                          confirmLabel="Yes, delete it"
                          iconLeft="trash-2"
                          size="sm"
                        >
                          Delete
                        </ConfirmSubmit>
                      </form>
                    </span>
                  ) : undefined
                }
              >
                <p
                  style={{
                    margin: 0,
                    fontSize: 'var(--type-body-sm-size)',
                    color: 'var(--text-secondary)',
                    whiteSpace: 'pre-wrap',
                  }}
                >
                  {t.body.length > 240 ? `${t.body.slice(0, 240).trimEnd()}…` : t.body}
                </p>
                <div style={{ fontSize: 'var(--type-body-sm-size)', color: 'var(--text-muted)' }}>
                  {t.createdBy ? `Created by ${personName(t.createdBy)}` : 'Created'} on{' '}
                  {formatDate(t.createdAt)}
                </div>
              </Card>
            ))}
          </CardGrid>
        )}
      </Panel>

      {editing ? (
        <Modal open closedHref={BASE} title="Edit template">
          {errorMessage ? (
            <p
              role="alert"
              style={{
                margin: '0 0 var(--space-5)',
                padding: 'var(--space-3) var(--space-4)',
                borderRadius: 'var(--radius-input)',
                background: 'var(--status-error-bg)',
                color: 'var(--status-error-fg)',
                fontSize: 'var(--type-body-sm-size)',
              }}
            >
              {errorMessage}
            </p>
          ) : null}
          <form
            action={updateTemplateAction}
            style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-5)' }}
          >
            <input type="hidden" name="id" value={editing.id} />
            <Field label="Name" htmlFor="edit-name" required>
              <Input
                id="edit-name"
                name="name"
                required
                maxLength={120}
                defaultValue={params.name ?? editing.name}
              />
            </Field>
            <Field label="Subject" htmlFor="edit-subject" hint="Optional. Clear it to remove it.">
              <Input
                id="edit-subject"
                name="subject"
                maxLength={200}
                defaultValue={params.subject ?? editing.subject ?? ''}
              />
            </Field>
            <Field label="Body" htmlFor="edit-body" required>
              <Textarea
                id="edit-body"
                name="body"
                rows={8}
                required
                maxLength={10000}
                defaultValue={editing.body}
              />
            </Field>
            {/*
              Said out loud, because the opposite is the reasonable guess.
              Editing a template changes what the NEXT message starts from; it
              does not rewrite anything already sent, since the body is copied
              into the message at compose time.
            */}
            <p style={{ margin: 0, color: 'var(--text-secondary)' }}>
              Changes apply to messages written from here on. Messages already sent keep the wording
              they went out with.
            </p>
            <div style={{ display: 'flex', gap: 'var(--space-3)', flexWrap: 'wrap' }}>
              <SubmitButton variant="primary" iconLeft="save" pendingLabel="Saving…">
                Save changes
              </SubmitButton>
              <Button href={BASE} variant="secondary">
                Cancel
              </Button>
            </div>
          </form>
        </Modal>
      ) : null}
    </DetailShell>
  )
}
