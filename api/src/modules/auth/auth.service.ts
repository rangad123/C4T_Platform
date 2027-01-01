import {
  Role,
  UserStatus,
  OrgMemberRole,
  OrganisationStatus,
  TesterStatus,
  PasswordAlgo,
  FileScope,
} from '@prisma/client'
import { prisma } from '../../lib/prisma.js'
import { CUSTOMER_SIDE_ROLES } from '../../lib/access/team.js'
import { verifyTesterOnEmailConfirmed } from '../testers/testers.service.js'
import {
  findInvitee,
  invitationState,
  verifyOrganisationOnEmailConfirmed,
} from '../organisations/organisations.service.js'
import { hashPassword, verifyPassword, needsRehash } from '../../lib/password.js'
import { isLegacyAlgo, verifyStoredPassword } from '../../lib/legacy-password.js'
import type { GoogleIdentity } from '../../lib/oauth/google.js'
import {
  signAccessToken,
  generateRefreshToken,
  generateOpaqueToken,
  hashToken,
  SESSION_ABSOLUTE_TTL_MS,
  SESSION_IDLE_TTL_MS,
  PASSWORD_RESET_TTL_MS,
  EMAIL_VERIFY_TTL_MS,
} from '../../lib/tokens.js'
import {
  AppError,
  ConflictError,
  UnauthorizedError,
  BadRequestError,
  ForbiddenError,
  NotFoundError,
} from '../../lib/errors.js'
import { sendMail, verificationEmail, passwordResetEmail } from '../../lib/mailer.js'
import { logger } from '../../lib/logger.js'
import { buildStorageKey, deleteObject, putObject } from '../../lib/storage.js'
import { env } from '../../config/env.js'
import { decodeResume } from '../../lib/tester-signup.js'
import type { RegisterInput, CompleteInvitationInput, LoginInput } from './auth.schema.js'

const MAX_FAILED_LOGINS = 8
const LOCKOUT_MS = 15 * 60 * 1000

export interface SessionTokens {
  accessToken: string
  refreshToken: string
  sessionId: string
  refreshExpiresAt: Date
}

/** Reasons a session can be torn down. Stored for support and audit. */
export type RevokeReason =
  | 'logout'
  | 'logout_all'
  | 'token_reuse'
  | 'password_changed'
  | 'password_reset'
  | 'account_suspended'
  | 'account_deleted'
  | 'admin'
  | 'google_claimed_unverified'

export interface PublicUser {
  id: string
  email: string
  role: Role
  status: UserStatus
  firstName: string | null
  lastName: string | null
  emailVerified: boolean
  avatarFileId: string | null
  permissions: string[]
  organisationId: string | null
  testerProfileId: string | null
}

function slugify(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
}

/** Loads the role, permissions and scope needed for a token and for /me. */
async function loadPublicUser(userId: string): Promise<PublicUser> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      email: true,
      role: true,
      status: true,
      firstName: true,
      lastName: true,
      emailVerifiedAt: true,
      /**
       * For the header avatar. Included in the session payload rather than
       * fetched separately because every authenticated page already reads
       * this endpoint, and a second request per page to draw one thumbnail
       * would be a poor trade. Replacing a picture writes a new FileObject
       * and repoints this id, so the URL changes on its own and no
       * cache-busting is needed.
       */
      avatarFileId: true,
      permissions: { select: { permission: { select: { code: true } } } },
      // One rule, the same as `/v1/ai-studio/people`: the earliest team that
      // is still open. Unordered, a customer on two teams was reported in
      // either one (AI Studio keeps a customer inside this organisation), and
      // a closed one still counted.
      orgMemberships: {
        where: { organisation: { deletedAt: null } },
        select: { organisationId: true },
        orderBy: { createdAt: 'asc' },
        take: 1,
      },
      testerProfile: { select: { id: true } },
    },
  })
  if (!user) throw new NotFoundError('User')

  return {
    id: user.id,
    email: user.email,
    role: user.role,
    status: user.status,
    firstName: user.firstName,
    lastName: user.lastName,
    emailVerified: user.emailVerifiedAt !== null,
    avatarFileId: user.avatarFileId,
    permissions: user.permissions.map((p) => p.permission.code),
    // A team row left on a tester or staff account by a role change grants
    // nothing (lib/access/relations.ts), so it names no organisation either.
    organisationId: CUSTOMER_SIDE_ROLES.includes(user.role)
      ? (user.orgMemberships[0]?.organisationId ?? null)
      : null,
    testerProfileId: user.testerProfile?.id ?? null,
  }
}

/**
 * Opens a new session row and mints the first token pair for it.
 *
 * The access token is only a pointer: it names this session, and every request
 * re-reads the row. Nothing about the user's role or permissions is baked in.
 */
async function openSession(
  user: PublicUser,
  context: { userAgent?: string; ipAddress?: string },
): Promise<SessionTokens> {
  const { raw, hash } = generateRefreshToken()
  const now = Date.now()
  const absoluteExpiresAt = new Date(now + SESSION_ABSOLUTE_TTL_MS)
  const idleExpiresAt = new Date(now + SESSION_IDLE_TTL_MS)

  const session = await prisma.session.create({
    data: {
      userId: user.id,
      refreshTokenHash: hash,
      absoluteExpiresAt,
      idleExpiresAt,
      userAgent: context.userAgent?.slice(0, 512) ?? null,
      ipAddress: context.ipAddress ?? null,
    },
    select: { id: true },
  })

  const accessToken = signAccessToken({
    userId: user.id,
    sessionId: session.id,
    role: user.role,
  })

  return {
    accessToken,
    refreshToken: raw,
    sessionId: session.id,
    // The refresh cookie should not outlive the session itself.
    refreshExpiresAt: absoluteExpiresAt < idleExpiresAt ? absoluteExpiresAt : idleExpiresAt,
  }
}

// ─── Registration ────────────────────────────────────────────────────────────

export async function register(
  input: RegisterInput,
  context: { userAgent?: string; ipAddress?: string },
): Promise<{ user: PublicUser; tokens: SessionTokens }> {
  const existing = await prisma.user.findUnique({
    where: { email: input.email },
    select: { id: true },
  })
  if (existing) {
    // Registration is not an account-enumeration oracle we can fully close
    // (the UX requires telling people their email is taken), but we say no more
    // than that.
    throw new ConflictError('An account with this email already exists')
  }

  const passwordHash = await hashPassword(input.password)

  // A tester's resume is stored before the account exists, so a refused file
  // creates nothing. The schema already made it required for a tester.
  let resume: { storageKey: string; name: string; mimeType: string; sizeBytes: number } | null =
    null
  if (input.intendedRole === Role.TESTER && input.resume) {
    const { bytes, mimeType } = decodeResume(input.resume)
    const storageKey = buildStorageKey(FileScope.TESTER_DOCUMENT, input.resume.name)
    await putObject(storageKey, bytes, mimeType)
    resume = { storageKey, name: input.resume.name, mimeType, sizeBytes: bytes.length }
  }

  const userId = await prisma
    .$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          email: input.email,
          passwordHash,
          role: input.intendedRole,
          status: UserStatus.PENDING,
          firstName: input.firstName,
          lastName: input.lastName ?? null,
          phone: input.phone ?? null,
          countryCode: input.countryCode ?? null,
        },
        select: { id: true },
      })

      // A CUSTOMER registration also creates the organisation and makes the
      // registrant its owner (§2.4).
      if (input.intendedRole === Role.CUSTOMER && input.organisationName) {
        const base = slugify(input.organisationName) || 'org'
        let slug = base
        for (
          let i = 2;
          await tx.organisation.findUnique({ where: { slug }, select: { id: true } });
          i++
        ) {
          slug = `${base}-${i}`
        }

        const org = await tx.organisation.create({
          data: {
            name: input.organisationName,
            slug,
            status: OrganisationStatus.PENDING,
            contactEmail: input.email,
          },
          select: { id: true },
        })

        await tx.organisationMember.create({
          data: {
            organisationId: org.id,
            userId: user.id,
            orgRole: OrgMemberRole.OWNER,
            joinedAt: new Date(),
          },
        })
      }

      // A TESTER registration opens an application for Admin review (§2.2).
      if (input.intendedRole === Role.TESTER) {
        const resumeFile = resume
          ? await tx.fileObject.create({
              data: {
                scope: FileScope.TESTER_DOCUMENT,
                storageKey: resume.storageKey,
                driver: env.STORAGE_DRIVER,
                originalName: resume.name,
                mimeType: resume.mimeType,
                sizeBytes: resume.sizeBytes,
                uploadedById: user.id,
                isComplete: true,
              },
              select: { id: true },
            })
          : null
        await tx.testerProfile.create({
          data: {
            userId: user.id,
            status: TesterStatus.PENDING,
            countryCode: input.countryCode ?? null,
            linkedinUrl: input.linkedinUrl ?? null,
            resumeFileId: resumeFile?.id ?? null,
          },
        })
      }

      return user.id
    })
    .catch(async (err: unknown) => {
      // A refused account (say a second click with the same email) must not
      // leave its stored resume behind with nothing pointing at it.
      if (resume) await deleteObject(resume.storageKey).catch(() => undefined)
      throw err
    })

  await sendVerificationEmail(userId, input.email)

  const user = await loadPublicUser(userId)
  const tokens = await openSession(user, context)
  return { user, tokens }
}

/**
 * §42 — the open invitation behind a link, or a refusal saying why it is not
 * usable. Looked up by token hash only.
 */
async function openInvitation(rawToken: string) {
  const invitation = await prisma.organisationInvitation.findUnique({
    where: { tokenHash: hashToken(rawToken) },
    select: {
      id: true,
      email: true,
      orgRole: true,
      acceptedAt: true,
      revokedAt: true,
      expiresAt: true,
      organisation: { select: { id: true, name: true, deletedAt: true } },
    },
  })
  if (!invitation || invitation.organisation.deletedAt) throw new NotFoundError('Invitation')

  const state = invitationState(invitation)
  if (state === 'ACCEPTED') throw new ConflictError('That invitation has already been used')
  if (state === 'REVOKED') throw new ConflictError('That invitation was withdrawn')
  if (state === 'EXPIRED') throw new ConflictError('That invitation has expired')
  return invitation
}

/**
 * An invitation addressed to an account that may not be signed in through it:
 * deleted, not a customer, or suspended / archived by the platform (migrated
 * legacy accounts include password-less ARCHIVED rows). The link must never
 * revive such an account.
 */
function assertInviteeMayJoin(invitee: Awaited<ReturnType<typeof findInvitee>>): void {
  if (
    invitee &&
    (invitee.deletedAt ||
      (invitee.role !== Role.CUSTOMER && invitee.role !== Role.USER) ||
      invitee.status === UserStatus.SUSPENDED ||
      invitee.status === UserStatus.ARCHIVED)
  ) {
    throw new ConflictError(
      'This invitation cannot be used. Ask whoever invited you for a new one.',
    )
  }
}

/**
 * §42 — what the invitation page shows before the person sets a password:
 * the invited address, the name the inviter typed, and the team. Holding the
 * link is what entitles the reader to this; it signs nobody in.
 */
export async function previewInvitation(rawToken: string) {
  const invitation = await openInvitation(rawToken)
  const [invitee, account] = await Promise.all([
    findInvitee(invitation.email),
    prisma.user.findUnique({
      where: { email: invitation.email },
      select: { firstName: true, lastName: true, phone: true },
    }),
  ])
  assertInviteeMayJoin(invitee)
  return {
    email: invitation.email,
    organisation: { name: invitation.organisation.name },
    // An account that can sign in already accepts by signing in, never here.
    hasAccount: invitee?.usable ?? false,
    firstName: invitee?.usable ? null : (account?.firstName ?? null),
    lastName: invitee?.usable ? null : (account?.lastName ?? null),
    phone: invitee?.usable ? null : (account?.phone ?? null),
  }
}

/**
 * §42 — the invited person sets a password and their details, joins the
 * inviting organisation and is signed in, in that order.
 *
 * No session exists before this succeeds, so nothing in the app is reachable
 * until the password is set. An account that can already sign in is refused
 * and sent to the normal sign-in: an invitation link never signs an existing
 * account in or changes its password. The conditional updates make a second
 * use of the link, or a race with "Forgot password", fail rather than
 * overwrite.
 */
export async function completeInvitation(
  input: CompleteInvitationInput,
  context: { userAgent?: string; ipAddress?: string },
): Promise<{
  user: PublicUser
  tokens: SessionTokens
  organisation: { id: string; name: string }
  orgRole: OrgMemberRole
}> {
  const invitation = await openInvitation(input.token)

  const invitee = await findInvitee(invitation.email)
  assertInviteeMayJoin(invitee)
  if (invitee?.usable) {
    throw new ConflictError(
      'An account with this email already exists. Sign in to accept the invitation.',
    )
  }

  const passwordHash = await hashPassword(input.password)
  const now = new Date()
  const details = {
    passwordHash,
    passwordAlgo: PasswordAlgo.ARGON2ID,
    role: Role.CUSTOMER,
    status: UserStatus.ACTIVE,
    // Using the emailed link proves the mailbox.
    emailVerifiedAt: now,
    firstName: input.firstName,
    lastName: input.lastName?.length ? input.lastName : null,
    phone: input.phone?.length ? input.phone : null,
  }

  const userId = await prisma.$transaction(async (tx) => {
    const used = await tx.organisationInvitation.updateMany({
      // The same token, still open: a Resend or Withdraw that lands while this
      // request is in flight wins.
      where: {
        id: invitation.id,
        tokenHash: hashToken(input.token),
        acceptedAt: null,
        revokedAt: null,
        expiresAt: { gt: now },
      },
      data: { acceptedAt: now },
    })
    if (used.count === 0) throw new ConflictError('That invitation has already been used')

    let id: string
    if (invitee) {
      const set = await tx.user.updateMany({
        // Never revives a suspended or archived account.
        where: {
          id: invitee.id,
          passwordHash: null,
          status: { in: [UserStatus.PENDING, UserStatus.ACTIVE] },
        },
        data: details,
      })
      if (set.count === 0) {
        throw new ConflictError(
          'An account with this email already exists. Sign in to accept the invitation.',
        )
      }
      id = invitee.id
    } else {
      // An invitation sent before accounts were created up front.
      id = (
        await tx.user.create({
          data: { email: invitation.email, ...details },
          select: { id: true },
        })
      ).id
    }
    await tx.organisationMember.upsert({
      where: { organisationId_userId: { organisationId: invitation.organisation.id, userId: id } },
      create: {
        organisationId: invitation.organisation.id,
        userId: id,
        orgRole: invitation.orgRole,
        invitedAt: now,
        joinedAt: now,
      },
      update: { joinedAt: now },
    })
    return id
  })

  const user = await loadPublicUser(userId)
  const tokens = await openSession(user, context)
  return {
    user,
    tokens,
    organisation: { id: invitation.organisation.id, name: invitation.organisation.name },
    orgRole: invitation.orgRole,
  }
}

// ─── Login ───────────────────────────────────────────────────────────────────

export async function login(
  input: LoginInput,
  context: { userAgent?: string; ipAddress?: string },
): Promise<{ user: PublicUser; tokens: SessionTokens }> {
  const record = await prisma.user.findUnique({
    where: { email: input.email },
    select: {
      id: true,
      passwordHash: true,
      passwordAlgo: true,
      status: true,
      deletedAt: true,
      lockedUntil: true,
      // Used only to tell an OAuth-only user WHICH provider to use, rather
      // than reporting a wrong password for one they never set.
      oauthAccounts: { select: { provider: true } },
    },
  })

  // Uniform failure message and a real hash comparison on the miss path, so
  // response timing does not reveal whether the account exists.
  //
  // A deactivated account (an admin's "Archive" sets `deletedAt` too) that
  // has a password goes on to the check below, so the right password is told
  // "deactivated" rather than "did not match", which sent people to a reset
  // that mails nothing. A wrong one still reads as a miss. A closed account's
  // address was rewritten (`deleteUser`), so nobody types it.
  if (!record || (record.deletedAt && !record.passwordHash)) {
    await verifyPassword(
      '$argon2id$v=19$m=19456,t=2,p=1$c29tZXNhbHRzb21lc2FsdA$0000000000000000000000000000000000000000000',
      input.password,
    )
    throw new UnauthorizedError('Incorrect email or password')
  }

  /*
   * The refusals below carry their own codes: the sign-in page shows a
   * sentence per code, and a bare UNAUTHORIZED or FORBIDDEN read there as
   * "email and password did not match" or "Sign-in failed".
   */
  if (record.lockedUntil && record.lockedUntil > new Date()) {
    throw new AppError(
      403,
      'ACCOUNT_LOCKED',
      'Too many failed attempts. Try again in a few minutes.',
    )
  }

  /**
   * An account created through Google has no password. Rejecting it with
   * "incorrect email or password" would be a lie that sends the user round a
   * reset loop for a credential that does not exist, so it is named instead.
   *
   * This leaks that the address is registered — but so does the reset form, and
   * the alternative is a support ticket from every Google user who forgets how
   * they signed up.
   */
  if (!record.passwordHash) {
    const provider = record.oauthAccounts[0]?.provider
    throw provider === 'google'
      ? new AppError(
          401,
          'GOOGLE_LOGIN_PASSWORD_REQUIRED',
          'This account uses Google sign-in. Use the "Continue with Google" button.',
        )
      : new AppError(
          401,
          'PASSWORD_NOT_SET',
          'This account has no password set. Reset your password to create one.',
        )
  }

  /**
   * Legacy rows from the MySQL platform hold an MD5 or SHA-1 digest that Argon2
   * cannot parse — see lib/legacy-password.ts. Route by the recorded algorithm
   * rather than guessing from the hash on every login.
   */
  const usingLegacy = isLegacyAlgo(record.passwordAlgo)
  const valid = await verifyStoredPassword(
    { passwordHash: record.passwordHash, passwordAlgo: record.passwordAlgo },
    input.password,
  )

  if (!valid) {
    // A lock that has run out starts the count again (owner decision, round 8
    // question 10), so the first typo after waiting does not lock at once.
    // Conditional on the stale lock, so of a burst only the first one resets.
    if (record.lockedUntil) {
      await prisma.user.updateMany({
        where: { id: record.id, lockedUntil: { lte: new Date() } },
        data: { failedLoginCount: 0, lockedUntil: null },
      })
    }
    // Counted in the database, not from the value read above: wrong guesses
    // sent at the same time all read the same count, so writing "read + 1"
    // let a burst of any size add one and never reach the lock.
    const { failedLoginCount } = await prisma.user.update({
      where: { id: record.id },
      data: { failedLoginCount: { increment: 1 } },
      select: { failedLoginCount: true },
    })
    if (failedLoginCount >= MAX_FAILED_LOGINS) {
      await prisma.user.update({
        where: { id: record.id },
        data: { lockedUntil: new Date(Date.now() + LOCKOUT_MS) },
      })
    }
    throw new UnauthorizedError('Incorrect email or password')
  }

  if (record.status === UserStatus.SUSPENDED)
    throw new AppError(403, 'ACCOUNT_UNAVAILABLE', 'This account is suspended')
  if (record.status === UserStatus.ARCHIVED || record.deletedAt)
    throw new AppError(403, 'ACCOUNT_UNAVAILABLE', 'This account is deactivated')

  /**
   * UPGRADE THE HASH. This is the only moment the plaintext is legitimately in
   * memory, so it is the only moment a stored digest can be strengthened
   * without asking the user for anything.
   *
   * Two cases converge here:
   *   - a legacy MD5/SHA-1 row, which must be replaced outright; and
   *   - an Argon2 hash produced under weaker parameters than we now use.
   *
   * `needsRehash` only understands Argon2 encodings, so it is not consulted for
   * legacy rows — those are always rehashed.
   */
  const rehash =
    usingLegacy || needsRehash(record.passwordHash) ? await hashPassword(input.password) : undefined

  await prisma.user.update({
    where: { id: record.id },
    data: {
      failedLoginCount: 0,
      lockedUntil: null,
      lastLoginAt: new Date(),
      ...(rehash ? { passwordHash: rehash, passwordAlgo: PasswordAlgo.ARGON2ID } : {}),
    },
  })

  const user = await loadPublicUser(record.id)
  const tokens = await openSession(user, context)
  return { user, tokens }
}

// ─── Refresh (with rotation + reuse detection) ───────────────────────────────

/**
 * Rotates the refresh token in place on its session and mints a fresh access
 * token. The session id never changes, so "sign out this device" keeps working
 * across an arbitrary number of rotations.
 *
 * Reuse detection: the superseded hash is retained in `previousTokenHash`.
 * Presenting it means the token was captured and replayed, so the session is
 * destroyed rather than rotated — the attacker and the legitimate holder both
 * lose access, and the user re-authenticates.
 */
export async function refresh(
  rawToken: string,
  context: { userAgent?: string; ipAddress?: string },
): Promise<{ user: PublicUser; tokens: SessionTokens }> {
  const tokenHash = hashToken(rawToken)

  const session = await prisma.session.findFirst({
    where: { OR: [{ refreshTokenHash: tokenHash }, { previousTokenHash: tokenHash }] },
    select: {
      id: true,
      userId: true,
      refreshTokenHash: true,
      previousTokenHash: true,
      rotationCount: true,
      revokedAt: true,
      absoluteExpiresAt: true,
      idleExpiresAt: true,
      user: { select: { status: true, deletedAt: true } },
    },
  })

  if (!session) throw new UnauthorizedError('Invalid refresh token')

  // Replay of an already-rotated token.
  if (session.previousTokenHash === tokenHash) {
    await revokeSessionById(session.id, 'token_reuse')
    logger.warn(
      { sessionId: session.id, userId: session.userId, rotationCount: session.rotationCount },
      'Refresh token reuse detected — session destroyed',
    )
    throw new UnauthorizedError(
      'This session was ended for security reasons. Please sign in again.',
    )
  }

  if (session.revokedAt) throw new UnauthorizedError('Session has been signed out')

  const now = new Date()
  if (session.absoluteExpiresAt <= now) throw new UnauthorizedError('Session expired')
  if (session.idleExpiresAt <= now)
    throw new UnauthorizedError('Session timed out through inactivity')

  if (!session.user || session.user.deletedAt)
    throw new UnauthorizedError('Account no longer exists')
  if (session.user.status === UserStatus.SUSPENDED)
    throw new ForbiddenError('This account is suspended')
  if (session.user.status === UserStatus.ARCHIVED)
    throw new ForbiddenError('This account is deactivated')

  const user = await loadPublicUser(session.userId)
  const { raw, hash } = generateRefreshToken()

  // Extend the idle window, but never past the absolute ceiling.
  const nextIdle = new Date(now.getTime() + SESSION_IDLE_TTL_MS)
  const idleExpiresAt = nextIdle < session.absoluteExpiresAt ? nextIdle : session.absoluteExpiresAt

  await prisma.session.update({
    where: { id: session.id },
    data: {
      refreshTokenHash: hash,
      previousTokenHash: session.refreshTokenHash,
      rotationCount: { increment: 1 },
      lastUsedAt: now,
      idleExpiresAt,
      userAgent: context.userAgent?.slice(0, 512) ?? undefined,
      ipAddress: context.ipAddress ?? undefined,
    },
  })

  const accessToken = signAccessToken({
    userId: user.id,
    sessionId: session.id,
    role: user.role,
  })

  return {
    user,
    tokens: {
      accessToken,
      refreshToken: raw,
      sessionId: session.id,
      refreshExpiresAt: idleExpiresAt,
    },
  }
}

// ─── Session management ──────────────────────────────────────────────────────

async function revokeSessionById(sessionId: string, reason: RevokeReason): Promise<void> {
  await prisma.session.updateMany({
    where: { id: sessionId, revokedAt: null },
    data: { revokedAt: new Date(), revokedReason: reason },
  })
}

export async function logout(rawToken: string | undefined): Promise<void> {
  if (!rawToken) return
  await prisma.session.updateMany({
    where: { refreshTokenHash: hashToken(rawToken), revokedAt: null },
    data: { revokedAt: new Date(), revokedReason: 'logout' },
  })
}

/** Sign-out by the session an access token names (`sub` + `sid`, both signed). */
export async function endSession(userId: string, sessionId: string): Promise<void> {
  await prisma.session.updateMany({
    where: { id: sessionId, userId, revokedAt: null },
    data: { revokedAt: new Date(), revokedReason: 'logout' },
  })
}

/**
 * Ends every session for a user.
 * `exceptSessionId` keeps the caller's current session alive, which is what you
 * want for "sign out my other devices".
 */
export async function revokeAllSessions(
  userId: string,
  reason: RevokeReason,
  exceptSessionId?: string,
): Promise<number> {
  const result = await prisma.session.updateMany({
    where: {
      userId,
      revokedAt: null,
      ...(exceptSessionId ? { id: { not: exceptSessionId } } : {}),
    },
    data: { revokedAt: new Date(), revokedReason: reason },
  })
  return result.count
}

export async function logoutAll(userId: string, exceptSessionId?: string): Promise<number> {
  return revokeAllSessions(userId, 'logout_all', exceptSessionId)
}

/** The user's own device list, for a "where you're signed in" screen. */
export async function listSessions(userId: string, currentSessionId?: string) {
  const now = new Date()
  const sessions = await prisma.session.findMany({
    // Both ceilings: a device left unused past the idle window can no longer
    // sign anything in, so listing it as "signed in" was wrong.
    where: {
      userId,
      revokedAt: null,
      absoluteExpiresAt: { gt: now },
      idleExpiresAt: { gt: now },
    },
    select: {
      id: true,
      userAgent: true,
      ipAddress: true,
      createdAt: true,
      lastUsedAt: true,
      absoluteExpiresAt: true,
      idleExpiresAt: true,
    },
    orderBy: { lastUsedAt: 'desc' },
  })
  return sessions.map((s) => ({ ...s, isCurrent: s.id === currentSessionId }))
}

/** Ends one specific session. Users may only end their own. */
export async function revokeSession(userId: string, sessionId: string): Promise<void> {
  const session = await prisma.session.findFirst({
    where: { id: sessionId, userId },
    select: { id: true },
  })
  if (!session) throw new NotFoundError('Session')
  await revokeSessionById(sessionId, 'logout')
}

/**
 * Housekeeping: drop rows that can no longer authenticate anything. Safe to run
 * from a cron. Revoked rows are kept for a grace period so support can still
 * answer "why was I signed out?".
 */
export async function pruneExpiredSessions(revokedGraceDays = 30): Promise<number> {
  const now = new Date()
  const graceCutoff = new Date(now.getTime() - revokedGraceDays * 86_400_000)
  const result = await prisma.session.deleteMany({
    where: {
      OR: [{ absoluteExpiresAt: { lt: now } }, { revokedAt: { lt: graceCutoff } }],
    },
  })
  return result.count
}

// ─── Email verification ──────────────────────────────────────────────────────

export async function sendVerificationEmail(userId: string, email: string): Promise<void> {
  const { raw, hash } = generateOpaqueToken()
  await prisma.emailVerificationToken.create({
    data: { userId, tokenHash: hash, expiresAt: new Date(Date.now() + EMAIL_VERIFY_TTL_MS) },
  })
  await sendMail(verificationEmail(email, raw))
}

export async function resendVerification(email: string): Promise<void> {
  const user = await prisma.user.findUnique({
    where: { email },
    select: { id: true, email: true, emailVerifiedAt: true },
  })
  // Silent no-op on unknown or already-verified addresses: this endpoint must
  // not confirm whether an email is registered.
  if (!user || user.emailVerifiedAt) return
  await sendVerificationEmail(user.id, user.email)
}

export async function verifyEmail(rawToken: string): Promise<PublicUser> {
  const stored = await prisma.emailVerificationToken.findUnique({
    where: { tokenHash: hashToken(rawToken) },
    select: { id: true, userId: true, expiresAt: true, usedAt: true },
  })

  if (!stored || stored.usedAt)
    throw new BadRequestError('This verification link is invalid or already used')
  if (stored.expiresAt < new Date()) throw new BadRequestError('This verification link has expired')

  const verifiedNow = await prisma.$transaction(async (tx) => {
    // Claimed only while still unused, so a double press spends the link once
    // and the second gets the same "already used" as a later click would.
    const claimed = await tx.emailVerificationToken.updateMany({
      where: { id: stored.id, usedAt: null },
      data: { usedAt: new Date() },
    })
    if (claimed.count === 0) {
      throw new BadRequestError('This verification link is invalid or already used')
    }
    // The first proof keeps its date; a second link changes nothing.
    const verified = await tx.user.updateMany({
      where: { id: stored.userId, emailVerifiedAt: null },
      data: { emailVerifiedAt: new Date() },
    })
    if (verified.count !== 1) return false
    // Promote out of PENDING only. updateMany lets us filter on
    // status, so verifying an old link can never resurrect a suspended or
    // deactivated account.
    await tx.user.updateMany({
      where: { id: stored.userId, status: UserStatus.PENDING },
      data: { status: UserStatus.ACTIVE },
    })
    return true
  })

  // Only when this link is what verified the address, as in `resetPassword`:
  // a second link from the same inbox, used after an admin moved the account,
  // tester or organisation back to pending, leaves it where the admin put it.
  // No-ops for anyone the respective function does not apply to — see each
  // one's own doc comment for why they are separate from the transaction
  // above rather than folded into it.
  if (verifiedNow) {
    await verifyTesterOnEmailConfirmed(stored.userId)
    await verifyOrganisationOnEmailConfirmed(stored.userId)
  }

  return loadPublicUser(stored.userId)
}

// ─── Password reset ──────────────────────────────────────────────────────────

export async function forgotPassword(email: string): Promise<{ userId: string | null }> {
  const user = await prisma.user.findUnique({
    where: { email },
    select: { id: true, email: true, deletedAt: true },
  })
  // Always returns success to the caller regardless — see the controller.
  // The userId is returned so the controller can audit the attempt regardless
  // of whether the address matched — without leaking that fact to the caller.
  if (!user || user.deletedAt) return { userId: null }

  // Invalidate any outstanding reset tokens so only the newest link works.
  await prisma.passwordResetToken.updateMany({
    where: { userId: user.id, usedAt: null },
    data: { usedAt: new Date() },
  })

  const { raw, hash } = generateOpaqueToken()
  await prisma.passwordResetToken.create({
    data: {
      userId: user.id,
      tokenHash: hash,
      expiresAt: new Date(Date.now() + PASSWORD_RESET_TTL_MS),
    },
  })

  await sendMail(passwordResetEmail(user.email, raw))
  return { userId: user.id }
}

export async function resetPassword(rawToken: string, newPassword: string): Promise<string> {
  const stored = await prisma.passwordResetToken.findUnique({
    where: { tokenHash: hashToken(rawToken) },
    select: { id: true, userId: true, expiresAt: true, usedAt: true },
  })

  if (!stored || stored.usedAt)
    throw new BadRequestError('This reset link is invalid or already used')
  if (stored.expiresAt < new Date()) throw new BadRequestError('This reset link has expired')

  const passwordHash = await hashPassword(newPassword)

  const verifiedNow = await prisma.$transaction(async (tx) => {
    // Claimed only while still unused: two submits of one link set one password.
    const claimed = await tx.passwordResetToken.updateMany({
      where: { id: stored.id, usedAt: null },
      data: { usedAt: new Date() },
    })
    if (claimed.count === 0) throw new BadRequestError('This reset link is invalid or already used')
    await tx.user.update({
      where: { id: stored.userId },
      // The new hash is Argon2id whatever the row held before: a migrated
      // account left on its legacy algorithm would check this hash as MD5 or
      // SHA-1 and refuse the password just set.
      data: {
        passwordHash,
        passwordAlgo: PasswordAlgo.ARGON2ID,
        failedLoginCount: 0,
        lockedUntil: null,
      },
    })
    // A password reset ends every existing session. Because auth is stateful,
    // this takes effect immediately rather than at token expiry — which is the
    // whole point when the reset was triggered by a suspected compromise.
    await tx.session.updateMany({
      where: { userId: stored.userId, revokedAt: null },
      data: { revokedAt: new Date(), revokedReason: 'password_reset' },
    })
    // The emailed link proves the mailbox just as the verification link does,
    // so an account still waiting on verification is verified here too.
    const verified = await tx.user.updateMany({
      where: { id: stored.userId, emailVerifiedAt: null },
      data: { emailVerifiedAt: new Date() },
    })
    if (verified.count !== 1) return false
    await tx.user.updateMany({
      where: { id: stored.userId, status: UserStatus.PENDING },
      data: { status: UserStatus.ACTIVE },
    })
    return true
  })
  // Only when this reset is what verified the address: an account verified
  // earlier and then moved back to PENDING by an admin stays where the admin
  // put it, as does an organisation an admin created PENDING.
  if (verifiedNow) {
    await verifyTesterOnEmailConfirmed(stored.userId)
    await verifyOrganisationOnEmailConfirmed(stored.userId)
  }
  return stored.userId
}

/**
 * `keepSessionId` lets the caller stay signed in on the device they changed the
 * password from, while every other session is ended.
 */
export async function changePassword(
  userId: string,
  currentPassword: string,
  newPassword: string,
  keepSessionId?: string,
): Promise<void> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { passwordHash: true, passwordAlgo: true },
  })
  if (!user) throw new NotFoundError('User')

  /**
   * A Google-only account has no password to change. Sending it down the
   * verification path would compare against null and report "current password
   * is incorrect", which is both false and a dead end — there is no password
   * they could type that would work.
   *
   * Setting a first password belongs in the reset flow, which proves control of
   * the mailbox. This endpoint requires the existing one by definition.
   */
  if (!user.passwordHash) {
    throw new BadRequestError(
      'This account signs in with Google and has no password. Use "Forgot password" to set one.',
    )
  }

  const valid = await verifyStoredPassword(
    { passwordHash: user.passwordHash, passwordAlgo: user.passwordAlgo },
    currentPassword,
  )
  // Its own code, not UNAUTHORIZED: the web reads that code as an expired
  // token, refreshes and sends the password again, which spent two of the
  // ten tries `changePasswordLimiter` allows for every typo.
  if (!valid) throw new AppError(401, 'WRONG_PASSWORD', 'Current password is incorrect')

  const passwordHash = await hashPassword(newPassword)

  await prisma.$transaction([
    prisma.user.update({
      where: { id: userId },
      data: { passwordHash, passwordAlgo: PasswordAlgo.ARGON2ID },
    }),
    prisma.session.updateMany({
      where: {
        userId,
        revokedAt: null,
        ...(keepSessionId ? { id: { not: keepSessionId } } : {}),
      },
      data: { revokedAt: new Date(), revokedReason: 'password_changed' },
    }),
  ])
}

export { loadPublicUser }

/* ─── Google sign-in ────────────────────────────────────────────────────────
 *
 * One entry point for both "sign in" and "sign up". Google does not tell us
 * which the user intended, and asking them to pick the right button before we
 * know whether they have an account is a needless dead end.
 */

/** Which role a brand-new Google account should be created as. */
export type GoogleSignUpRole = typeof Role.CUSTOMER | typeof Role.TESTER

export interface GoogleSignInResult {
  user: PublicUser
  tokens: SessionTokens
  /** True when this call created the account rather than signing one in. */
  created: boolean
}

/**
 * Signs a user in from a verified Google identity, creating or linking as
 * needed.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * THE LINKING RULE, AND WHY IT IS WHAT IT IS
 *
 * Three cases, resolved in this order:
 *
 *  1. The Google subject is already linked → sign that user in. The `sub` claim
 *     is the join key, never the email: a Google account's address can change,
 *     and matching on it would hand the account to whoever inherits the old
 *     address.
 *
 *  2. No link, but a local account exists with the same VERIFIED address →
 *     attach the identity to it. This is the migration path for legacy users:
 *     someone who has always signed in with a password can press "Continue with
 *     Google" and land in the same account rather than a duplicate.
 *
 *     ⚠ THE `email_verified` CHECK IS LOad-BEARING. Without it, anyone able to
 *     create a Google account claiming an address could take over the local
 *     account holding it. Google only sets the flag for addresses it controls
 *     or has confirmed, so an unverified identity is refused rather than linked.
 *
 *  3. Neither → create a new account in `signUpRole`.
 *
 * A linked account keeps its existing password. Google becomes an additional
 * way in, not a replacement, so nobody is locked out if they later revoke access
 * on Google's side.
 */
/**
 * Whether this Google identity already maps to an account — the same two
 * lookups `signInWithGoogle` does below (a linked `OAuthAccount`, or a local
 * account with the same email), without creating anything. Used to gate the
 * "Continue with Google" button on `/login`: that flow must not silently
 * register a stranger just because they picked an account on Google's
 * consent screen, unlike `/register`'s Google button, which SHOULD.
 */
export async function googleIdentityExists(identity: GoogleIdentity): Promise<boolean> {
  const link = await prisma.oAuthAccount.findUnique({
    where: { provider_providerSubject: { provider: 'google', providerSubject: identity.subject } },
    select: { userId: true },
  })
  if (link) return true

  const existing = await prisma.user.findUnique({
    where: { email: identity.email },
    select: { id: true },
  })
  return existing !== null
}

export async function signInWithGoogle(
  identity: GoogleIdentity,
  signUpRole: GoogleSignUpRole,
  context: { userAgent?: string; ipAddress?: string },
): Promise<GoogleSignInResult> {
  // ── 1. Known identity ────────────────────────────────────────────────────
  const link = await prisma.oAuthAccount.findUnique({
    where: { provider_providerSubject: { provider: 'google', providerSubject: identity.subject } },
    select: { userId: true, user: { select: { status: true, deletedAt: true } } },
  })

  if (link) {
    assertUsableStatus(link.user)

    await prisma.user.update({
      where: { id: link.userId },
      data: { lastLoginAt: new Date(), failedLoginCount: 0, lockedUntil: null },
    })
    const user = await loadPublicUser(link.userId)
    return { user, tokens: await openSession(user, context), created: false }
  }

  /**
   * Linking (2) and creating (3) both rest on Google vouching for the address.
   * An unverified identity is refused for both rather than creating a PENDING
   * account: Google sign-in never sends our own verification email, so such an
   * account could never be verified, and mailing one would let whoever holds
   * that Google login get a verified account on someone else's address the
   * moment the mailbox owner clicks.
   */
  if (!identity.emailVerified) {
    throw new AppError(
      401,
      'GOOGLE_EMAIL_UNVERIFIED',
      'Google has not verified this email address. Use email and password instead.',
    )
  }

  // ── 2. Existing local account with the same verified address ─────────────
  const existing = await prisma.user.findUnique({
    where: { email: identity.email },
    select: { id: true, status: true, deletedAt: true, emailVerifiedAt: true },
  })

  if (existing) {
    assertUsableStatus(existing)

    // An account whose address was never verified may not belong to the person
    // who owns that mailbox: anyone can register someone else's address with a
    // password of their own. Google proving the address is the first real proof
    // of ownership, so whatever was set up before it (the password and any open
    // session) is dropped. The owner can set a password later through "Forgot
    // password", which mails the now-proven address.
    const unverifiedClaim = existing.emailVerifiedAt === null

    await prisma.$transaction([
      ...(unverifiedClaim
        ? [
            prisma.session.updateMany({
              where: { userId: existing.id, revokedAt: null },
              data: {
                revokedAt: new Date(),
                revokedReason: 'google_claimed_unverified' satisfies RevokeReason,
              },
            }),
          ]
        : []),
      prisma.oAuthAccount.create({
        data: {
          userId: existing.id,
          provider: 'google',
          providerSubject: identity.subject,
          providerEmail: identity.email,
        },
      }),
      prisma.user.update({
        where: { id: existing.id },
        data: {
          lastLoginAt: new Date(),
          failedLoginCount: 0,
          lockedUntil: null,
          ...(unverifiedClaim ? { passwordHash: null, emailVerifiedAt: new Date() } : {}),
          // Google vouching for the address is at least as strong as our own
          // emailed link, so an unverified local account becomes verified and
          // active here rather than being left in limbo. Only then, as with the
          // tester and organisation below: an account that was verified and
          // then moved back to pending by an admin stays pending, and keeps
          // the date it was first verified.
          ...(unverifiedClaim && existing.status === UserStatus.PENDING
            ? { status: UserStatus.ACTIVE }
            : {}),
        },
      }),
    ])

    // Google has verified this email (checked above), and a verified email is
    // what makes a pending tester and a customer's pending organisation
    // active, as `verifyEmail` does. Only when this sign-in is what verified
    // the address, so it never re-opens a tester or organisation an admin
    // moved back to pending.
    if (unverifiedClaim) {
      await verifyTesterOnEmailConfirmed(existing.id)
      await verifyOrganisationOnEmailConfirmed(existing.id)
    }

    const user = await loadPublicUser(existing.id)
    return { user, tokens: await openSession(user, context), created: false }
  }

  // ── 3. New account ───────────────────────────────────────────────────────
  const userId = await prisma.$transaction(async (tx) => {
    const created = await tx.user.create({
      data: {
        email: identity.email,
        // No password. `login` detects this and directs them back to Google
        // rather than reporting a wrong password for one they never set.
        passwordHash: null,
        role: signUpRole,
        // Google has already proven the address (checked above), so there is
        // nothing for our own verification email to add.
        status: UserStatus.ACTIVE,
        emailVerifiedAt: new Date(),
        firstName: identity.firstName ?? null,
        lastName: identity.lastName ?? null,
        lastLoginAt: new Date(),
      },
      select: { id: true },
    })

    await tx.oAuthAccount.create({
      data: {
        userId: created.id,
        provider: 'google',
        providerSubject: identity.subject,
        providerEmail: identity.email,
      },
    })

    // Mirrors `register`: a tester signing up opens an application for Admin
    // review (§2.2). A customer's organisation is NOT created here — Google
    // gives us no company name, so that is collected during onboarding.
    if (signUpRole === Role.TESTER) {
      // Google vouching for the address counts as a confirmed email, which is
      // what makes a tester active (see `verifyTesterOnEmailConfirmed`).
      await tx.testerProfile.create({
        data: {
          userId: created.id,
          status: TesterStatus.ACTIVE,
          verifiedAt: new Date(),
        },
      })
    }

    return created.id
  })

  const user = await loadPublicUser(userId)
  return { user, tokens: await openSession(user, context), created: true }
}

/**
 * Shared status gate for the Google paths. A 403, which the callback shows as
 * "suspended or deactivated": Google has proven who this is, so there is
 * nothing to hide, and the 401 a deactivated (`deletedAt`) account used to
 * get read as "Google sign-in could not be verified. Try again".
 */
function assertUsableStatus(user: { status: UserStatus; deletedAt: Date | null }): void {
  if (user.status === UserStatus.SUSPENDED) throw new ForbiddenError('This account is suspended')
  if (user.status === UserStatus.ARCHIVED || user.deletedAt)
    throw new ForbiddenError('This account is deactivated')
}
