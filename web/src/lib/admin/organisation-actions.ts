'use server'

import { redirect } from 'next/navigation'
import { revalidatePath } from 'next/cache'
/**
 * `actionFetch`, not `serverFetch` — the access cookie lives 15 minutes and
 * `serverFetch` cannot refresh it, so this Server Action simply failed for
 * anyone who had the form open longer than that. The try/catch below already
 * turned that into a message; it was the wrong message, blaming the input for
 * an expired session.
 */
import { actionFetch } from '@/lib/api/action-fetch'
import { refusalSentence } from '@/lib/api/refusal'
import { ApiError } from '@/lib/api/types'
import { getUser } from '@/lib/auth/session'
import { formTrimmed } from '@/lib/form-data'
import { combinePhoneFromForm } from '@/lib/phone/combine'

interface OrganisationResponse {
  id: string
}

/**
 * Create a new organisation.
 *
 * The API auto-generates the slug from the name; we do not collect a slug
 * field on the form so the two cannot drift apart. `ownerUserId` is
 * optional — leaving it blank is the path an admin takes when the customer
 * will be invited afterwards, which is the common case.
 *
 * On success, redirect to the new detail page (`/app/admin/organisations/<id>`)
 * so the freshly created record is the one the user is looking at and the
 * back button takes them to the list with the new row in place.
 *
 * On failure, RETURN the sentence to show: the form (`keepInputOnRefusal`)
 * shows it and keeps every field. It used to redirect, which emptied the form,
 * and every refusal but a 409 read "Check the form", when the API had said
 * which field ("website: Invalid url") or that the owner id was not a customer.
 */
export async function createOrganisationAction(formData: FormData): Promise<string | undefined> {
  await getUser()

  const body = {
    name: formTrimmed(formData, 'name'),
    status: formTrimmed(formData, 'status') || 'PENDING',
    industry: formTrimmed(formData, 'industry') || undefined,
    contactEmail: formTrimmed(formData, 'contactEmail') || undefined,
    contactPhone: combinePhoneFromForm(formData, 'contactPhone') || undefined,
    website: formTrimmed(formData, 'website') || undefined,
    addressLine1: formTrimmed(formData, 'addressLine1') || undefined,
    addressLine2: formTrimmed(formData, 'addressLine2') || undefined,
    city: formTrimmed(formData, 'city') || undefined,
    state: formTrimmed(formData, 'state') || undefined,
    postalCode: formTrimmed(formData, 'postalCode') || undefined,
    countryCode: formTrimmed(formData, 'countryCode') || undefined,
    taxId: formTrimmed(formData, 'taxId') || undefined,
    notes: formTrimmed(formData, 'notes') || undefined,
    ownerUserId: formTrimmed(formData, 'ownerUserId') || undefined,
  }

  let id: string
  try {
    const response = await actionFetch<OrganisationResponse>('organisations', {
      method: 'POST',
      body,
    })
    id = response.id
  } catch (err) {
    if (err instanceof ApiError && err.status === 409)
      return 'An organisation already uses that email or name. Pick another and try again.'
    if (err instanceof ApiError && err.status === 401)
      return 'Your session has ended. Sign in again in another tab, then create the organisation.'
    const sentence = refusalSentence(err)
    return sentence
      ? `The organisation was not created. ${sentence}`
      : "Couldn't create the organisation. Try again in a moment."
  }

  revalidatePath('/app/admin/organisations')
  redirect(`/app/admin/organisations/${id}`)
}
