import { z } from 'zod'
import { phoneField } from '../../lib/phone.js'
import { passwordField as password } from '../../lib/password-policy.js'
import { Role } from '@prisma/client'
import { ISO_COUNTRY_CODES } from '../../lib/iso-countries.js'
import { linkedinUrlField, resumeUploadField } from '../../lib/tester-signup.js'

const email = z.string().trim().toLowerCase().email('Enter a valid email address').max(255)

export const registerSchema = z
  .object({
    email,
    password,
    firstName: z.string().trim().min(1).max(80),
    lastName: z.string().trim().min(1).max(80).optional(),
    phone: phoneField.optional(),
    countryCode: z
      .string()
      .trim()
      .length(2)
      .toUpperCase()
      .refine((c) => ISO_COUNTRY_CODES.has(c), 'Not a valid ISO 3166-1 country code')
      .optional(),
    /**
     * SELF-REGISTRATION IS CUSTOMER OR TESTER ONLY, and the choice is required.
     *
     * Those are the two things a stranger can be to this platform: someone who
     * wants testing done, and someone who wants to do it. They lead to entirely
     * different onboarding — a CUSTOMER gets an organisation, a TESTER gets a
     * profile queued for Admin review (§2.2) — so there is no sensible default
     * and the caller must say which.
     *
     * `USER` was previously accepted and defaulted to. It is the "registered but
     * not yet onboarded" state (§2.1), which is a state the platform can put
     * someone IN, not a thing anyone signs up as: it grants access to nothing
     * and leaves the account in limbo with no route out.
     *
     * ADMIN and SUB_ADMIN are created by an Admin, never by signup.
     */
    intendedRole: z.enum([Role.CUSTOMER, Role.TESTER], {
      errorMap: () => ({ message: 'Choose whether you are signing up as a customer or a tester' }),
    }),
    /** Required when intendedRole is CUSTOMER — creates the organisation. */
    organisationName: z.string().trim().min(2).max(160).optional(),
    /**
     * Set when this signup is completing a team invitation (§42) rather than
     * starting fresh. A customer in this case joins the inviting organisation
     * once they accept the invitation — they must not also get a brand-new
     * one of their own, so `organisationName` is not required here.
     */
    joiningViaInvitation: z.boolean().optional(),
    /** Both required when intendedRole is TESTER; ignored for a customer. */
    linkedinUrl: linkedinUrlField.optional(),
    resume: resumeUploadField.optional(),
    acceptedTerms: z.literal(true, {
      errorMap: () => ({ message: 'You must accept the Terms of Use to register' }),
    }),
  })
  .refine(
    (data) =>
      data.intendedRole !== Role.CUSTOMER || !!data.organisationName || data.joiningViaInvitation,
    {
      message: 'Organisation name is required for a customer account',
      path: ['organisationName'],
    },
  )
  .refine((data) => data.intendedRole !== Role.TESTER || !!data.linkedinUrl, {
    message: 'Add your LinkedIn profile URL',
    path: ['linkedinUrl'],
  })
  .refine((data) => data.intendedRole !== Role.TESTER || !!data.resume, {
    message: 'Upload your resume',
    path: ['resume'],
  })

/** §42 — the token from a team invitation link. */
export const invitationTokenSchema = z.object({
  token: z.string().trim().min(10).max(500),
})

/**
 * §42 — the "Set your password and details" step an invited person completes.
 * No email and no role: the account was created on the invited address when
 * the invitation was sent, as a customer of the inviting organisation.
 */
export const completeInvitationSchema = invitationTokenSchema.extend({
  password,
  firstName: z.string().trim().min(1).max(80),
  lastName: z.string().trim().max(80).optional(),
  phone: phoneField.optional(),
  acceptedTerms: z.literal(true, {
    errorMap: () => ({ message: 'You must accept the Terms of Use to continue' }),
  }),
})

export const loginSchema = z.object({
  email,
  password: z.string().min(1, 'Password is required').max(200),
})

export const refreshSchema = z.object({
  /** Optional: the token normally arrives in an httpOnly cookie. */
  refreshToken: z.string().min(1).optional(),
})

/** Body of `POST /v1/auth/google/exchange` — see auth.controller.ts's `googleExchange`. */
export const googleExchangeSchema = z.object({
  code: z.string().min(1, 'code is required'),
  /** The `c4t_oauth_handoff` cookie of the browser completing the sign-in. */
  binding: z.string().min(1).max(256).optional(),
})

export const forgotPasswordSchema = z.object({ email })

export const resetPasswordSchema = z.object({
  token: z.string().min(1, 'Reset token is required'),
  password,
})

export const verifyEmailSchema = z.object({
  token: z.string().min(1, 'Verification token is required'),
})

export const resendVerificationSchema = z.object({ email })

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Current password is required'),
  newPassword: password,
})

export type RegisterInput = z.infer<typeof registerSchema>
export type CompleteInvitationInput = z.infer<typeof completeInvitationSchema>
export type LoginInput = z.infer<typeof loginSchema>
export type ResetPasswordInput = z.infer<typeof resetPasswordSchema>
export type ChangePasswordInput = z.infer<typeof changePasswordSchema>
