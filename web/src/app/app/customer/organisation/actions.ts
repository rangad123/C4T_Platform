'use server'

import { revalidatePath } from 'next/cache'
import { requireRole } from '@/lib/auth/session'
import { redirect } from 'next/navigation'
import { actionFetch } from '@/lib/api/action-fetch'
import { ApiError } from '@/lib/api/types'
import { formTrimmed } from '@/lib/form-data'
import { combinePhoneFromForm } from '@/lib/phone/combine'
import { ORG_MEMBER_ROLES, isOneOf } from '@/lib/domain/enums'
import { refusedAsSuspended } from '@/lib/suspended-organisation'

/**
 * Server Actions for the customer's own organisation (§2.4).
 *
 * Mirrors `admin/organisations/[id]/actions.ts`, minus status/notes/archive —
 * a customer never touches those. The profile save hits `.../profile`, the
 * customer-only endpoint (`updateOwnOrganisationSchema`), not the bare `:id`
 * PATCH admin uses (that one requires `organisation.write`, a permission a
 * customer never holds).
 */

const DETAIL_PATH = '/app/customer/organisation'

const CLEARABLE_PROFILE_FIELDS = [
  'website',
  'industry',
  'addressLine1',
  'addressLine2',
  'city',
  'state',
  'postalCode',
  'taxId',
]

function failureNotice(error: unknown, overrides: Record<number, string> = {}): string {
  if (error instanceof ApiError) {
    const override = overrides[error.status]
    if (override) return override
    // Same 403 as "not an owner" below, but a different reason — showing
    // that message to someone who IS the owner would be actively wrong, not
    // just unhelpful.
    if (error.status === 403 && error.message.includes('Verify your email')) {
      return 'email-not-verified'
    }
    if (error.status === 403) return 'forbidden-write'
    if (error.status === 404) return 'missing'
    if (error.status === 400 || error.status === 422) return 'invalid'
  }
  return 'failed'
}

function profileBody(formData: FormData): Record<string, string> {
  const body: Record<string, string> = {}

  const name = formTrimmed(formData, 'name')
  if (name) body.name = name

  for (const field of CLEARABLE_PROFILE_FIELDS) {
    body[field] = formTrimmed(formData, field)
  }
  body.contactPhone = combinePhoneFromForm(formData, 'contactPhone')

  const contactEmail = formTrimmed(formData, 'contactEmail')
  if (contactEmail) body.contactEmail = contactEmail

  const countryCode = formTrimmed(formData, 'countryCode')
  if (countryCode) body.countryCode = countryCode

  return body
}

/** POST organisations/mine: a customer with no organisation names one and owns it. */
export async function createOwnOrganisationAction(formData: FormData): Promise<void> {
  await requireRole(['CUSTOMER'])
  const name = formTrimmed(formData, 'name')

  let notice = 'organisation-created'
  if (name.length < 2) {
    notice = 'invalid'
  } else {
    try {
      await actionFetch<unknown>('organisations/mine', { method: 'POST', body: { name } })
      revalidatePath(DETAIL_PATH)
    } catch (error) {
      notice = failureNotice(error, { 409: 'already-member' })
    }
  }

  redirect(`${DETAIL_PATH}?notice=${notice}`, 'replace')
}

/** The profile form's labels, for naming the fields a 422 refused. */
const PROFILE_LABELS: Record<string, string> = {
  name: 'Name',
  website: 'Website',
  industry: 'Industry',
  contactEmail: 'Contact email',
  contactPhone: 'Contact phone',
  addressLine1: 'Address line 1',
  addressLine2: 'Address line 2',
  city: 'City',
  state: 'State',
  postalCode: 'Postal code',
  countryCode: 'Country',
  taxId: 'Tax id',
}

/** What a refused profile save says, inside the dialog that keeps the input. */
function profileRefusal(error: unknown): string {
  const notice = failureNotice(error)
  if (notice === 'invalid' && error instanceof ApiError && Array.isArray(error.details)) {
    const labels = (error.details as { field?: unknown }[])
      .map((issue) => PROFILE_LABELS[String(issue.field)])
      .filter((label): label is string => Boolean(label))
    if (labels.length > 0)
      return `Check ${[...new Set(labels)].join(', ')}: not accepted as entered.`
  }
  return PROFILE_REFUSALS[notice] ?? PROFILE_REFUSALS.failed!
}

const PROFILE_REFUSALS: Record<string, string> = {
  invalid: 'Those values were not accepted. Check them and save again.',
  'forbidden-write': 'Only an owner can make that change.',
  'email-not-verified': 'Verify your email address before changing billing details.',
  missing: 'Your organisation is no longer there. Reload the page.',
  failed: 'That did not save. Try again in a moment.',
}

/**
 * PATCH organisations/:id/profile.
 *
 * A refusal is RETURNED: the dialog (`TrackedForm` with `keepInputOnRefusal`)
 * stays open with what was typed. A redirect closed it and dropped every field.
 */
export async function updateOrgProfileAction(formData: FormData): Promise<string | undefined> {
  const id = formTrimmed(formData, 'id')
  if (!id) return PROFILE_REFUSALS.failed

  try {
    await actionFetch<unknown>(`organisations/${id}/profile`, {
      method: 'PATCH',
      body: profileBody(formData),
    })
  } catch (error) {
    return profileRefusal(error)
  }

  revalidatePath(DETAIL_PATH)
  redirect(`${DETAIL_PATH}?notice=profile-saved`, 'replace')
}

/** PATCH organisations/:id/members/:userId. */
export async function updateOrgMemberAction(formData: FormData): Promise<void> {
  const id = formTrimmed(formData, 'id')
  if (!id) return

  const userId = formTrimmed(formData, 'userId')
  const orgRole = formTrimmed(formData, 'orgRole')
  let notice = 'member-role-saved'

  if (!userId || !isOneOf(ORG_MEMBER_ROLES, orgRole)) {
    notice = 'invalid'
  } else {
    try {
      await actionFetch<unknown>(`organisations/${id}/members/${userId}`, {
        method: 'PATCH',
        body: { orgRole },
      })
      revalidatePath(DETAIL_PATH)
    } catch (error) {
      notice = failureNotice(error, { 409: 'last-owner' })
    }
  }

  redirect(`${DETAIL_PATH}?section=members&notice=${notice}`, 'replace')
}

/** DELETE organisations/:id/members/:userId. */
export async function removeOrgMemberAction(formData: FormData): Promise<void> {
  const id = formTrimmed(formData, 'id')
  if (!id) return

  const userId = formTrimmed(formData, 'userId')
  let notice = 'member-removed'

  if (!userId) {
    notice = 'invalid'
  } else {
    try {
      await actionFetch<unknown>(`organisations/${id}/members/${userId}`, { method: 'DELETE' })
      revalidatePath(DETAIL_PATH)
    } catch (error) {
      notice = failureNotice(error, { 409: 'last-owner' })
    }
  }

  redirect(`${DETAIL_PATH}?section=members&notice=${notice}`, 'replace')
}

// ─── Team invitations (§42) ──────────────────────────────────────────────────

/**
 * Invites someone to the team by email address, from Organisation → Members
 * or from a project's page (`projectId`, `returnTo`). Also the "Resend"
 * button, which re-posts the email and role of a pending invitation.
 *
 * The API owns every rule — owner-only, already-a-member, a first name for a
 * new account, re-invite refreshes rather than duplicates — so this maps its
 * failures to codes the page turns into sentences. `returnTo` only ever goes
 * back to this page or to one of the customer's project pages.
 */
export async function inviteTeamMemberAction(formData: FormData): Promise<void> {
  await requireRole(['CUSTOMER'])

  const id = formTrimmed(formData, 'id')
  const email = formTrimmed(formData, 'email')
  const projectId = formTrimmed(formData, 'projectId')
  const returnTo = formTrimmed(formData, 'returnTo')
  const back = /^\/app\/customer\/projects\/[a-z0-9]+$/.test(returnTo)
    ? `${returnTo}?`
    : `${DETAIL_PATH}?section=members&`
  if (!id) return
  if (!email) redirect(`${back}notice=invite-email`)

  let kind = 'invited'
  try {
    const result = await actionFetch<{ kind: string }>(`organisations/${id}/invitations`, {
      method: 'POST',
      body: {
        email,
        firstName: formTrimmed(formData, 'firstName') || undefined,
        lastName: formTrimmed(formData, 'lastName') || undefined,
        orgRole: formTrimmed(formData, 'orgRole') || 'MEMBER',
        message: formTrimmed(formData, 'message') || undefined,
        projectId: projectId || undefined,
      },
    })
    kind = result.kind
  } catch (error) {
    const status = error instanceof ApiError ? error.status : 0
    const message = error instanceof ApiError ? error.message : ''
    const code =
      status === 409
        ? 'invite-exists'
        : status === 403 && message.includes('Verify your email')
          ? 'email-not-verified'
          : refusedAsSuspended(error)
            ? 'org-suspended'
            : status === 403
              ? 'invite-forbidden'
              : status === 422 && message.includes('first name')
                ? 'invite-name'
                : status === 422
                  ? 'invite-email'
                  : status === 400
                    ? 'invite-cannot'
                    : 'invite-failed'
    redirect(`${back}notice=${code}`)
  }

  revalidatePath(DETAIL_PATH)
  redirect(`${back}notice=${kind === 'added' ? 'invite-added' : 'invite-sent'}`)
}

/** Withdraws an invitation that has not been accepted. */
export async function revokeInvitationAction(formData: FormData): Promise<void> {
  await requireRole(['CUSTOMER'])

  const id = formTrimmed(formData, 'id')
  const invitationId = formTrimmed(formData, 'invitationId')
  if (!id || !invitationId) return

  try {
    await actionFetch(`organisations/${id}/invitations/${invitationId}`, { method: 'DELETE' })
  } catch {
    redirect(`${DETAIL_PATH}?section=members&notice=invite-failed`)
  }

  revalidatePath(DETAIL_PATH)
  redirect(`${DETAIL_PATH}?section=members&notice=invite-revoked`)
}
