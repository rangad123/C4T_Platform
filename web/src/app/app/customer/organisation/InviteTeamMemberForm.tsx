import type { NoticeCopy } from '@/components/admin/Notice'
import { Button } from '@/components/ds/core/Button'
import { SubmitButton } from '@/components/ds/core/SubmitButton'
import { Field } from '@/components/ds/forms/Field'
import { Input } from '@/components/ds/forms/Input'
import { Select } from '@/components/ds/forms/Select'
import { Textarea } from '@/components/ds/forms/Textarea'
import { titleCase } from '@/lib/admin/format'
import { ORG_MEMBER_ROLES } from '@/lib/domain/enums'
import { inviteTeamMemberAction } from './actions'

const MEMBER_ROLE_OPTIONS = ORG_MEMBER_ROLES.map((value) => ({ value, label: titleCase(value) }))

/** The notices `inviteTeamMemberAction` redirects with, on whichever page sent it. */
export const INVITE_NOTICES: Record<string, NoticeCopy> = {
  'invite-sent': {
    tone: 'success',
    message:
      'Invitation sent. Their account is ready; the emailed link lets them set a password and expires in 14 days.',
  },
  'invite-added': {
    tone: 'success',
    message:
      'They already had a Crowd4Test account, so they were added straight away and told by email.',
  },
  'invite-revoked': { tone: 'success', message: 'That invitation has been withdrawn.' },
  'invite-email': { tone: 'warning', message: 'Enter a valid email address to invite someone.' },
  'invite-name': { tone: 'warning', message: 'Enter their first name to invite them.' },
  'invite-exists': { tone: 'warning', message: 'That person is already on your team.' },
  'invite-cannot': {
    tone: 'error',
    message: 'That address belongs to an account that cannot join a customer team.',
  },
  'invite-forbidden': { tone: 'error', message: 'Only an owner can invite people.' },
  'invite-failed': {
    tone: 'error',
    message: 'That invitation could not be sent. Try again in a moment.',
  },
}

/**
 * §42 — invite someone by name and email. Used by Organisation → Members and
 * by a project's page; the second passes `projectId`, which the email names
 * and the invitation link lands on. Everyone in the organisation sees all of
 * its projects, so either way they join the organisation.
 */
export function InviteTeamMemberForm({
  organisationId,
  projectId,
  returnTo,
  cancelHref,
}: {
  organisationId: string
  projectId?: string
  returnTo?: string
  cancelHref: string
}) {
  return (
    <form
      action={inviteTeamMemberAction}
      style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}
    >
      <input type="hidden" name="id" value={organisationId} />
      {projectId ? <input type="hidden" name="projectId" value={projectId} /> : null}
      {returnTo ? <input type="hidden" name="returnTo" value={returnTo} /> : null}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
          gap: 'var(--space-4)',
        }}
      >
        <Field label="First name" htmlFor="inviteFirstName" required>
          <Input id="inviteFirstName" name="firstName" autoComplete="off" required maxLength={80} />
        </Field>
        <Field label="Last name" htmlFor="inviteLastName">
          <Input id="inviteLastName" name="lastName" autoComplete="off" maxLength={80} />
        </Field>
      </div>
      <div
        style={{
          display: 'flex',
          alignItems: 'flex-end',
          gap: 'var(--space-4)',
          flexWrap: 'wrap',
        }}
      >
        <Field
          label="Email address"
          htmlFor="inviteEmail"
          hint="We create their account and email a link to set a password. If they already have an account, they are added straight away."
          style={{ flex: '2 1 240px' }}
        >
          <Input
            id="inviteEmail"
            name="email"
            type="email"
            required
            placeholder="colleague@example.com"
          />
        </Field>
        <Field
          label="Org role"
          htmlFor="inviteRole"
          hint="Owners also manage the profile, members and Jira."
        >
          <Select
            id="inviteRole"
            name="orgRole"
            defaultValue="MEMBER"
            options={MEMBER_ROLE_OPTIONS}
            style={{ width: 150 }}
          />
        </Field>
      </div>
      <Field
        label="Invitation message"
        htmlFor="inviteMessage"
        hint="Optional. Included in the email so they know why they are being added."
      >
        <Textarea id="inviteMessage" name="message" rows={3} maxLength={1000} />
      </Field>
      <div style={{ display: 'flex', gap: 'var(--space-4)', flexWrap: 'wrap' }}>
        <SubmitButton variant="primary" iconLeft="plus" pendingLabel="Sending the invitation…">
          Send invitation
        </SubmitButton>
        <Button href={cancelHref} variant="ghost">
          Cancel
        </Button>
      </div>
    </form>
  )
}
