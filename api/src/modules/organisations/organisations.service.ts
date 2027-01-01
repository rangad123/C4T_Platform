import {
  Prisma,
  OrganisationStatus,
  OrgMemberRole,
  ProjectStatus,
  Role,
  UserStatus,
} from '@prisma/client'
import { generateOpaqueToken, hashToken } from '../../lib/tokens.js'
import { prisma } from '../../lib/prisma.js'
import {
  NotFoundError,
  ForbiddenError,
  ConflictError,
  BadRequestError,
  ValidationError,
} from '../../lib/errors.js'
import { buildMeta, buildOrderBy, toSkipTake } from '../../lib/pagination.js'
import { hasPermission, isAdminSide } from '../../middleware/authorize.js'
import { PERMISSIONS } from '../../config/permissions.js'
import {
  organisationScope,
  projectScope,
  scopedOrganisationFilter,
} from '../../lib/access/scopes.js'
import { assertEmailVerified } from '../../lib/access/verification.js'
import { assertNotSuspended, CUSTOMER_SIDE_ROLES, LIVE_TEAM_ROW } from '../../lib/access/team.js'
import { ORG_SORT_FIELDS, type ListOrganisationsQuery } from './organisations.schema.js'
import { createNotification } from '../notifications/notifications.service.js'
import { lockWallet } from '../org-finance/org-finance.service.js'
import { archiveProjects } from '../projects/projects.service.js'

/**
 * `kumar.shubham@corp.com` → `ku•••@corp.com`.
 *
 * Enough for the reader to recognise an address they own, not enough to learn
 * one they do not. Two visible characters rather than one because a single
 * letter is often ambiguous between a personal and a work address at the same
 * domain; more than two starts giving the local part away.
 */
function maskEmail(email: string): string {
  const [local = '', domain = ''] = email.split('@')
  if (!domain) return '•••'
  const visible = local.slice(0, 2)
  return `${visible}${'•'.repeat(3)}@${domain}`
}

const orgSelect = {
  id: true,
  name: true,
  slug: true,
  status: true,
  website: true,
  industry: true,
  contactEmail: true,
  contactPhone: true,
  addressLine1: true,
  addressLine2: true,
  city: true,
  state: true,
  postalCode: true,
  countryCode: true,
  taxId: true,
  logoFileId: true,
  onboardedAt: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.OrganisationSelect

/**
 * Resolves whether a caller may touch an organisation.
 * Admin-side roles see everything; a Customer sees only organisations they
 * belong to. Returns the caller's org role when they are a member.
 *
 * `manage` is a change to the organisation or its members: a customer must be
 * an OWNER, and a Sub-Admin must hold `organisation.write`, the same rule as
 * `organisation.manage_members` in lib/access/policy.ts.
 *
 * An archived organisation is gone for everyone, as `getOrganisation` and the
 * lists have it: nobody invites to it or changes its members.
 *
 * A Sub-Admin held to their assigned projects reaches only those projects'
 * organisations, as the list (organisationScope) has it.
 */
export async function assertOrgAccess(
  user: Express.AuthenticatedUser,
  organisationId: string,
  options: { manage?: boolean } = {},
): Promise<{ orgRole: OrgMemberRole | null }> {
  if (isAdminSide(user)) {
    if (options.manage && !hasPermission(user, PERMISSIONS.ORGANISATION_WRITE)) {
      throw new ForbiddenError('Missing required permission: organisation.write')
    }
    // `organisation.read` in policy.ts: without it a Sub-Admin sees only the
    // organisations they belong to, as the list (organisationScope) does.
    if (options.manage || hasPermission(user, PERMISSIONS.ORGANISATION_READ)) {
      const live = await prisma.organisation.findFirst({
        where: { id: organisationId, deletedAt: null, ...scopedOrganisationFilter(user) },
        select: { id: true },
      })
      if (!live) throw new NotFoundError('Organisation')
      return { orgRole: null }
    }
  }

  // Teams are customer-side (see CUSTOMER_SIDE_ROLES): a row left on a tester
  // or a member of staff by a role change opens nothing.
  const membership = CUSTOMER_SIDE_ROLES.includes(user.role)
    ? await prisma.organisationMember.findFirst({
        where: { organisationId, userId: user.id, organisation: { deletedAt: null } },
        select: { orgRole: true },
      })
    : null

  if (!membership) throw new NotFoundError('Organisation')
  if (options.manage && membership.orgRole !== OrgMemberRole.OWNER) {
    throw new ForbiddenError('Only an organisation owner can make this change')
  }
  return { orgRole: membership.orgRole }
}

/**
 * Scoped by the caller, exactly like projects and bugs: an admin sees every
 * organisation, a customer sees the ones they belong to, everyone else sees
 * none.
 *
 * This used to be admin-only, which meant a customer could open their own
 * organisation by id but never see it in a list — caught by the list/detail
 * invariant in tests/access/consistency.test.ts.
 */
export async function listOrganisations(
  user: Express.AuthenticatedUser,
  query: ListOrganisationsQuery,
) {
  const where: Prisma.OrganisationWhereInput = {
    deletedAt: null,
    ...organisationScope(user),
    ...(query.status ? { status: query.status } : {}),
    ...(query.search
      ? {
          OR: [
            { name: { contains: query.search, mode: 'insensitive' } },
            { contactEmail: { contains: query.search, mode: 'insensitive' } },
            { slug: { contains: query.search, mode: 'insensitive' } },
          ],
        }
      : {}),
  }

  const [items, total] = await Promise.all([
    prisma.organisation.findMany({
      where,
      select: {
        ...orgSelect,
        // Archived projects are soft-deleted and gone from every project list.
        _count: { select: { members: true, projects: { where: { deletedAt: null } } } },
      },
      orderBy: buildOrderBy(query.sort, query.order, ORG_SORT_FIELDS, 'createdAt'),
      ...toSkipTake(query),
    }),
    prisma.organisation.count({ where }),
  ])

  return { items, meta: buildMeta(query, total) }
}

/**
 * Organisations the calling Customer belongs to (§2.4). A row left on a tester
 * or a member of staff opens none of them (`assertOrgAccess`), so it lists none.
 */
export async function listMyOrganisations(userId: string) {
  const memberships = await prisma.organisationMember.findMany({
    where: {
      userId,
      organisation: { deletedAt: null },
      user: { role: { in: [...CUSTOMER_SIDE_ROLES] } },
    },
    select: { orgRole: true, organisation: { select: orgSelect } },
    orderBy: { createdAt: 'asc' },
  })
  return memberships.map((m) => ({ ...m.organisation, orgRole: m.orgRole }))
}

export async function getOrganisation(user: Express.AuthenticatedUser, id: string) {
  await assertOrgAccess(user, id)

  const org = await prisma.organisation.findFirst({
    where: { id, deletedAt: null },
    select: {
      ...orgSelect,
      notes: isAdminSide(user),
      members: {
        select: {
          orgRole: true,
          joinedAt: true,
          user: {
            select: { id: true, email: true, firstName: true, lastName: true, status: true },
          },
        },
      },
      // Customers are shown no transactions, not even how many: the ledger is the delivery team's.
      _count: {
        select: { projects: { where: { deletedAt: null } }, transactions: isAdminSide(user) },
      },
    },
  })

  if (!org) throw new NotFoundError('Organisation')
  return org
}

async function uniqueSlug(name: string, tx: Prisma.TransactionClient): Promise<string> {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'org'
  let slug = base
  for (
    let i = 2;
    await tx.organisation.findUnique({ where: { slug }, select: { id: true } });
    i++
  ) {
    slug = `${base}-${i}`
  }
  return slug
}

export async function createOrganisation(input: {
  name: string
  status: OrganisationStatus
  ownerUserId?: string
  notes?: string
  [key: string]: unknown
}) {
  const { ownerUserId, name, status, ...rest } = input

  return prisma.$transaction(async (tx) => {
    if (ownerUserId) {
      const owner = await tx.user.findUnique({
        where: { id: ownerUserId },
        select: { id: true, role: true, deletedAt: true },
      })
      if (!owner || owner.deletedAt) throw new BadRequestError('Owner user does not exist')
      // The same accounts `addMember` refuses: an owner is a member too, and a
      // tester or staff account owning a customer team would read its work.
      if (owner.role === Role.TESTER) {
        throw new BadRequestError('A tester account cannot own a customer organisation')
      }
      if (owner.role === Role.ADMIN || owner.role === Role.SUB_ADMIN) {
        throw new BadRequestError('A staff account cannot own a customer organisation')
      }
      // Promote a plain USER into a CUSTOMER when they are attached to an org.
      if (owner.role === Role.USER) {
        await tx.user.update({ where: { id: owner.id }, data: { role: Role.CUSTOMER } })
      }
    }

    const org = await tx.organisation.create({
      data: {
        // Profile fields first, so the authoritative name/slug/status below can
        // never be clobbered by a stray key in the request body.
        ...(rest as Omit<Prisma.OrganisationCreateInput, 'name' | 'slug' | 'status'>),
        name,
        status,
        slug: await uniqueSlug(name, tx),
        ...(status === OrganisationStatus.ACTIVE ? { onboardedAt: new Date() } : {}),
        ...(ownerUserId
          ? {
              members: {
                create: { userId: ownerUserId, orgRole: OrgMemberRole.OWNER, joinedAt: new Date() },
              },
            }
          : {}),
      },
      select: orgSelect,
    })

    return org
  })
}

/**
 * A customer with no organisation names one and becomes its owner. Google
 * sign-up creates a customer without one (Google gives no company name), and
 * without one they cannot create a project.
 *
 * Status follows `register`: PENDING until the email is verified, which
 * `verifyOrganisationOnEmailConfirmed` then promotes; a verified address
 * starts ACTIVE, as register plus verification would leave it. The user row
 * is locked first so a double submit cannot create two.
 */
export async function createOwnOrganisation(userId: string, name: string) {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM users WHERE id = ${userId} FOR UPDATE`
    const user = await tx.user.findUnique({
      where: { id: userId },
      select: {
        email: true,
        emailVerifiedAt: true,
        // Archived ones count too: an organisation an admin closed is not
        // reopened as a new one from here.
        orgMemberships: { select: { organisationId: true }, take: 1 },
      },
    })
    if (!user) throw new NotFoundError('User')
    if (user.orgMemberships.length > 0) {
      throw new ConflictError('You already belong to an organisation')
    }
    const status = user.emailVerifiedAt ? OrganisationStatus.ACTIVE : OrganisationStatus.PENDING
    return tx.organisation.create({
      data: {
        name,
        slug: await uniqueSlug(name, tx),
        status,
        contactEmail: user.email,
        ...(status === OrganisationStatus.ACTIVE ? { onboardedAt: new Date() } : {}),
        members: {
          create: { userId, orgRole: OrgMemberRole.OWNER, joinedAt: new Date() },
        },
      },
      select: orgSelect,
    })
  })
}

export async function updateOrganisation(
  user: Express.AuthenticatedUser,
  id: string,
  input: Record<string, unknown>,
) {
  // A Customer may edit only their own organisation, and only as OWNER.
  await assertOrgAccess(user, id, { manage: true })
  // These are the org's billing-relevant fields (contactEmail, taxId,
  // address, etc.) — admins editing on a customer's behalf are unaffected.
  if (!isAdminSide(user)) await assertEmailVerified(user.id)

  const existing = await prisma.organisation.findFirst({
    where: { id, deletedAt: null },
    select: { id: true, status: true, onboardedAt: true },
  })
  if (!existing) throw new NotFoundError('Organisation')
  // The label alone archives nothing: members keep their access and projects run on.
  if (
    input.status === OrganisationStatus.ARCHIVED &&
    existing.status !== OrganisationStatus.ARCHIVED
  ) {
    throw new BadRequestError('To archive an organisation, use Archive organisation instead')
  }

  const becomingActive =
    input.status === OrganisationStatus.ACTIVE && existing.status !== OrganisationStatus.ACTIVE

  return prisma.organisation.update({
    where: { id },
    data: {
      ...(input as Prisma.OrganisationUpdateInput),
      ...(becomingActive && !existing.onboardedAt ? { onboardedAt: new Date() } : {}),
    },
    select: orgSelect,
  })
}

/**
 * Mirrors `verifyTesterOnEmailConfirmed` for the other self-registration path
 * (§2.4): a CUSTOMER's organisation is created PENDING, same as a tester's
 * application, and email confirmation is the one thing every registrant does
 * — so it is what promotes the org out of PENDING too, rather than leaving it
 * to wait on an admin who has no reason to know it exists yet.
 *
 * Scoped to the OWNER specifically. A regular member confirming their own
 * email says nothing about whether the organisation itself is legitimate —
 * only the person who registered it is the one this action is about.
 *
 * No-op for a user who owns no organisation, or whose organisation has moved
 * past PENDING already (an admin's own decision, including having frozen or
 * archived it, must never be quietly re-opened by a stale click through an
 * old verification email).
 */
export async function verifyOrganisationOnEmailConfirmed(userId: string): Promise<void> {
  const membership = await prisma.organisationMember.findFirst({
    where: { userId, orgRole: OrgMemberRole.OWNER },
    select: { organisation: { select: { id: true, status: true, onboardedAt: true } } },
  })
  const org = membership?.organisation
  if (org?.status !== OrganisationStatus.PENDING) return

  // Conditional for the same reason as `verifyTesterOnEmailConfirmed`: two
  // confirmations at once promote and notify once.
  const moved = await prisma.organisation.updateMany({
    where: { id: org.id, status: OrganisationStatus.PENDING },
    data: {
      status: OrganisationStatus.ACTIVE,
      ...(org.onboardedAt ? {} : { onboardedAt: new Date() }),
    },
  })
  if (moved.count === 0) return

  await createNotification({
    userId,
    type: 'SYSTEM',
    title: 'Your organisation is now active',
    link: '/app/customer/organisation',
  })
}

/** A project awaiting approval or under way: testers, staff or the customer are waiting on it. */
const LIVE_PROJECT: ProjectStatus[] = [
  ProjectStatus.SUBMITTED,
  ProjectStatus.APPROVED,
  ProjectStatus.IN_PROGRESS,
  ProjectStatus.PAUSED,
]

/**
 * Soft delete, with no way back. Its remaining projects are archived with it, and its
 * members reach neither (owner decisions). Refused while a
 * project is live, or while the wallet holds anything: the wallet page closes with the
 * organisation.
 */
export async function archiveOrganisation(user: Express.AuthenticatedUser, id: string) {
  return prisma.$transaction(async (db) => {
    // Every wallet move takes this lock, so a top-up either lands before the check below or
    // finds the organisation archived.
    await lockWallet(db, id)
    const org = await db.organisation.findFirst({
      where: { id, deletedAt: null, ...scopedOrganisationFilter(user) },
      select: { walletBalanceMinor: true, lockedAmountMinor: true, walletCurrency: true },
    })
    if (!org) throw new NotFoundError('Organisation')

    // Archived first and checked after, so a draft submitted meanwhile is refused, not missed.
    // Only projects the caller can see, as `archiveProject` has it.
    const projects = await archiveProjects(db, {
      AND: [{ organisationId: id, status: { notIn: LIVE_PROJECT } }, projectScope(user)],
    })
    const left = { organisationId: id, deletedAt: null }
    const live = await db.project.findMany({
      where: { AND: [left, projectScope(user)] },
      orderBy: { createdAt: 'asc' },
      select: { title: true, reference: true },
    })
    if (live.length > 0) {
      const named = live.slice(0, 5).map((p) => `${p.title} (${p.reference})`)
      if (live.length > 5) named.push(`${live.length - 5} more`)
      throw new ConflictError(
        `Complete, cancel or archive the projects still awaiting approval or under way first: ${named.join(', ')}.`,
      )
    }
    if ((await db.project.count({ where: left })) > 0) {
      throw new ConflictError(
        'This organisation has projects you do not have access to. Ask an administrator to archive it.',
      )
    }

    // One wallet, in one currency: what is free and what is set aside for builds.
    const held = org.walletBalanceMinor + org.lockedAmountMinor
    if (held > 0n) {
      const money = (minor: bigint) =>
        new Intl.NumberFormat('en-IN', { style: 'currency', currency: org.walletCurrency }).format(
          Number(minor) / 100,
        )
      const aside =
        org.lockedAmountMinor > 0n
          ? `, ${money(org.lockedAmountMinor)} of it set aside for builds`
          : ''
      throw new ConflictError(
        `This organisation's wallet still holds ${money(held)}${aside}. An organisation with money in its wallet cannot be archived. Suspend it instead.`,
      )
    }

    const archived = await db.organisation.update({
      where: { id },
      data: { deletedAt: new Date(), status: OrganisationStatus.ARCHIVED },
      select: { id: true, status: true, deletedAt: true },
    })
    return { ...archived, archivedProjectIds: projects.map((p) => p.id) }
  })
}

// ─── Members ─────────────────────────────────────────────────────────────────

export async function addMember(
  user: Express.AuthenticatedUser,
  organisationId: string,
  input: { userId: string; orgRole: OrgMemberRole },
) {
  await assertOrgAccess(user, organisationId, { manage: true })
  // Owners bring people in by invitation, which the person accepts. Adding
  // an existing account directly, with no say from them, is the admin side's.
  if (!isAdminSide(user)) {
    throw new ForbiddenError('Invite people to your organisation; they join when they accept')
  }

  const target = await prisma.user.findUnique({
    where: { id: input.userId },
    select: { id: true, role: true, deletedAt: true },
  })
  if (!target || target.deletedAt) throw new BadRequestError('User does not exist')
  if (target.role === Role.TESTER) {
    throw new BadRequestError('A tester account cannot be added to a customer organisation')
  }
  if (target.role === Role.ADMIN || target.role === Role.SUB_ADMIN) {
    throw new BadRequestError('A staff account cannot be added to a customer organisation')
  }

  const existing = await prisma.organisationMember.findUnique({
    where: { organisationId_userId: { organisationId, userId: input.userId } },
    select: { id: true },
  })
  if (existing) throw new ConflictError('That user is already a member of this organisation')

  return prisma.$transaction(async (tx) => {
    if (target.role === Role.USER) {
      await tx.user.update({ where: { id: target.id }, data: { role: Role.CUSTOMER } })
    }
    return tx.organisationMember.create({
      data: { organisationId, userId: input.userId, orgRole: input.orgRole, joinedAt: new Date() },
      select: {
        orgRole: true,
        joinedAt: true,
        user: { select: { id: true, email: true, firstName: true, lastName: true } },
      },
    })
  })
}

export async function updateMember(
  user: Express.AuthenticatedUser,
  organisationId: string,
  userId: string,
  orgRole: OrgMemberRole,
) {
  await assertOrgAccess(user, organisationId, { manage: true })
  await assertNotLastOwner(organisationId, userId, orgRole)

  return prisma.organisationMember.update({
    where: { organisationId_userId: { organisationId, userId } },
    data: { orgRole },
    select: { orgRole: true, user: { select: { id: true, email: true } } },
  })
}

export async function removeMember(
  user: Express.AuthenticatedUser,
  organisationId: string,
  userId: string,
) {
  await assertOrgAccess(user, organisationId, { manage: true })
  await assertNotLastOwner(organisationId, userId, OrgMemberRole.MEMBER)

  await prisma.organisationMember.delete({
    where: { organisationId_userId: { organisationId, userId } },
  })
}

/**
 * An organisation must always retain at least one OWNER who can act: an open
 * customer-side account that is not suspended. An owner row left on a closed
 * account, or on a tester or member of staff, opens nothing (`assertOrgAccess`),
 * so it is not the owner that remains; the account-side check (`assertNotLastOwnerOfATeam` in
 * users.service.ts) counts the same way, except when everyone else is suspended. Such a row may itself be removed or
 * demoted freely: that leaves the team no worse off.
 */
async function assertNotLastOwner(
  organisationId: string,
  userId: string,
  nextRole: OrgMemberRole,
): Promise<void> {
  if (nextRole === OrgMemberRole.OWNER) return

  const current = await prisma.organisationMember.findUnique({
    where: { organisationId_userId: { organisationId, userId } },
    select: { orgRole: true, user: { select: { deletedAt: true, role: true } } },
  })
  if (!current) throw new NotFoundError('Organisation member')
  if (current.orgRole !== OrgMemberRole.OWNER) return
  if (current.user.deletedAt || !CUSTOMER_SIDE_ROLES.includes(current.user.role)) return

  const otherOwners = await prisma.organisationMember.count({
    where: {
      organisationId,
      orgRole: OrgMemberRole.OWNER,
      userId: { not: userId },
      user: { ...LIVE_TEAM_ROW.user, status: { not: UserStatus.SUSPENDED } },
    },
  })
  if (otherOwners === 0) {
    throw new ConflictError('An organisation must have at least one owner')
  }
}

// ─── Team invitations (§40-43) ───────────────────────────────────────────────

/**
 * Trims a note and turns an empty one into null.
 *
 * Written out rather than `x?.trim() || null` because `??` — which the lint
 * rule prefers — would keep an empty string, and "the inviter wrote nothing"
 * should be null in the column, not "".
 */
function blankToNull(value: string | undefined): string | null {
  const trimmed = value?.trim()
  if (!trimmed) return null
  return trimmed
}

/** Fourteen days. Long enough to survive a holiday, short enough to expire. */
const INVITATION_TTL_MS = 14 * 24 * 60 * 60 * 1000

const invitationSelect = {
  id: true,
  email: true,
  orgRole: true,
  message: true,
  expiresAt: true,
  acceptedAt: true,
  revokedAt: true,
  createdAt: true,
  invitedBy: { select: { id: true, firstName: true, lastName: true } },
} satisfies Prisma.OrganisationInvitationSelect

/** Open = not accepted, not revoked, not expired. */
export function invitationState(row: {
  acceptedAt: Date | null
  revokedAt: Date | null
  expiresAt: Date
}): 'ACCEPTED' | 'REVOKED' | 'EXPIRED' | 'PENDING' {
  if (row.acceptedAt) return 'ACCEPTED'
  if (row.revokedAt) return 'REVOKED'
  if (row.expiresAt.getTime() < Date.now()) return 'EXPIRED'
  return 'PENDING'
}

export async function listInvitations(user: Express.AuthenticatedUser, organisationId: string) {
  await assertOrgAccess(user, organisationId)
  const rows = await prisma.organisationInvitation.findMany({
    where: { organisationId },
    select: invitationSelect,
    orderBy: { createdAt: 'desc' },
  })
  return rows.map((row) => ({ ...row, state: invitationState(row) }))
}

/**
 * The account an invitation is addressed to, if there is one. `usable` means
 * the person can already sign in (a password or a Google link); an account
 * without either was pre-created by an invitation and is still waiting for
 * its owner to set a password from the emailed link.
 */
export async function findInvitee(email: string) {
  const user = await prisma.user.findUnique({
    where: { email },
    select: {
      id: true,
      role: true,
      deletedAt: true,
      status: true,
      firstName: true,
      passwordHash: true,
      oauthAccounts: { select: { id: true }, take: 1 },
    },
  })
  if (!user) return null
  return {
    id: user.id,
    role: user.role,
    deletedAt: user.deletedAt,
    status: user.status,
    firstName: user.firstName,
    usable: user.passwordHash !== null || user.oauthAccounts.length > 0,
  }
}

/**
 * §42 — invite someone to the team by email address, from Organisation →
 * Members or from a project's page (`projectId`). Owner-only, like every other
 * membership change here. A customer's access to a project comes from
 * membership of its organisation, so a project invitation is an organisation
 * invitation that names the project and lands on it.
 *
 * - No account under that address: one is created now (customer, the name the
 *   inviter typed, no password) and an invitation link is emailed. The link
 *   lets them set a password and their details, which is when they join.
 * - An account that can already sign in: it is added to the team at once and
 *   told so by email; its password and details are never touched, and no
 *   link signs it in.
 *
 * Re-inviting an address with an open invitation refreshes it (new token,
 * new expiry, new note) rather than stacking duplicates, which is also how
 * "Resend" works. The raw token is returned to the CALLER for the email; only
 * its hash is stored.
 */
async function inviteMemberOnce(
  user: Express.AuthenticatedUser,
  organisationId: string,
  input: {
    email: string
    firstName?: string
    lastName?: string
    orgRole?: OrgMemberRole
    message?: string
    projectId?: string
  },
) {
  await assertOrgAccess(user, organisationId, { manage: true })
  // Gates the INVITER's own verification, not the invitee's — the invitee's
  // address is proven by using the emailed link.
  if (!isAdminSide(user)) {
    await assertEmailVerified(user.id)
    await assertNotSuspended(organisationId)
  }

  const email = input.email.trim().toLowerCase()
  const orgRole = input.orgRole ?? OrgMemberRole.MEMBER

  const project = input.projectId
    ? await prisma.project.findFirst({
        where: { id: input.projectId, organisationId, deletedAt: null },
        select: { id: true, title: true },
      })
    : null
  if (input.projectId && !project) throw new NotFoundError('Project')

  const [organisation, inviter] = await Promise.all([
    prisma.organisation.findUnique({ where: { id: organisationId }, select: { name: true } }),
    prisma.user.findUnique({
      where: { id: user.id },
      select: { firstName: true, lastName: true },
    }),
  ])
  /**
   * The names come back with the result because the caller needs them for
   * the email and `AuthenticatedUser` carries an id and a role, not a name.
   */
  const context = {
    organisationName: organisation?.name ?? 'your team',
    invitedByName:
      [inviter?.firstName, inviter?.lastName].filter(Boolean).join(' ') || 'A teammate',
    project,
  }

  const invitee = await findInvitee(email)
  if (
    invitee &&
    (invitee.deletedAt ||
      !CUSTOMER_SIDE_ROLES.includes(invitee.role) ||
      invitee.status === UserStatus.SUSPENDED ||
      invitee.status === UserStatus.ARCHIVED)
  ) {
    throw new BadRequestError('That address cannot be added to a customer team')
  }
  if (invitee) {
    const alreadyMember = await prisma.organisationMember.findUnique({
      where: { organisationId_userId: { organisationId, userId: invitee.id } },
      select: { id: true },
    })
    if (alreadyMember) throw new ConflictError('That person is already on your team')
  }

  if (invitee?.usable) {
    const member = await prisma.$transaction(async (tx) => {
      if (invitee.role === Role.USER) {
        await tx.user.update({ where: { id: invitee.id }, data: { role: Role.CUSTOMER } })
      }
      const now = new Date()
      return tx.organisationMember.create({
        data: { organisationId, userId: invitee.id, orgRole, invitedAt: now, joinedAt: now },
        select: {
          orgRole: true,
          user: { select: { id: true, email: true } },
        },
      })
    })
    return { kind: 'added' as const, member, ...context }
  }

  if (!invitee && !input.firstName) {
    throw new ValidationError(
      [{ path: 'firstName', message: 'Enter their first name' }],
      'Enter their first name',
    )
  }

  const { raw, hash } = generateOpaqueToken()
  const expiresAt = new Date(Date.now() + INVITATION_TTL_MS)

  const invitation = await prisma.$transaction(async (tx) => {
    if (!invitee) {
      // No password and not verified: unusable until the link is used.
      await tx.user.create({
        data: {
          email,
          role: Role.CUSTOMER,
          status: UserStatus.PENDING,
          firstName: input.firstName,
          lastName: blankToNull(input.lastName),
        },
      })
    }
    return tx.organisationInvitation.upsert({
      where: { organisationId_email: { organisationId, email } },
      create: {
        organisationId,
        email,
        orgRole,
        message: blankToNull(input.message),
        tokenHash: hash,
        invitedById: user.id,
        expiresAt,
      },
      update: {
        orgRole,
        message: blankToNull(input.message),
        tokenHash: hash,
        invitedById: user.id,
        expiresAt,
        // Re-inviting revives a revoked or expired row rather than leaving it
        // dead alongside a new one.
        acceptedAt: null,
        revokedAt: null,
      },
      select: invitationSelect,
    })
  })

  return {
    kind: 'invited' as const,
    invitation: { ...invitation, state: invitationState(invitation) },
    token: raw,
    // A resend keeps the name the account was created with.
    firstName: invitee?.firstName ?? input.firstName ?? null,
    ...context,
  }
}

export async function inviteMember(
  user: Express.AuthenticatedUser,
  organisationId: string,
  input: Parameters<typeof inviteMemberOnce>[2],
) {
  try {
    return await inviteMemberOnce(user, organisationId, input)
  } catch (error) {
    // Two invites to the same new address at once: the loser finds the
    // winner's account and invitation on a second pass, and refreshes them.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      return inviteMemberOnce(user, organisationId, input)
    }
    throw error
  }
}

export async function revokeInvitation(
  user: Express.AuthenticatedUser,
  organisationId: string,
  invitationId: string,
) {
  await assertOrgAccess(user, organisationId, { manage: true })

  const row = await prisma.organisationInvitation.findFirst({
    where: { id: invitationId, organisationId },
    select: { id: true, acceptedAt: true },
  })
  if (!row) throw new NotFoundError('Invitation')
  if (row.acceptedAt) throw new ConflictError('That invitation has already been accepted')

  const updated = await prisma.organisationInvitation.update({
    where: { id: row.id },
    data: { revokedAt: new Date() },
    select: invitationSelect,
  })

  /*
    The account this invitation pre-created goes too, if it was never used:
    left behind, it would hold the address and refuse the person's own
    sign-up later. Nothing records which invitation created an account, so
    the delete matches only what an invitation creates and nothing else does:
    a customer still PENDING, never verified, never signed in, no password,
    no Google link, not migrated, on no team, and with no other organisation's
    invitation still open for that address.
  */
  const otherOpen = await prisma.organisationInvitation.count({
    where: {
      email: updated.email,
      acceptedAt: null,
      revokedAt: null,
      expiresAt: { gt: new Date() },
    },
  })
  if (otherOpen === 0) {
    await prisma.user.deleteMany({
      where: {
        email: updated.email,
        role: Role.CUSTOMER,
        status: UserStatus.PENDING,
        legacyId: null,
        deletedAt: null,
        lastLoginAt: null,
        emailVerifiedAt: null,
        passwordHash: null,
        oauthAccounts: { none: {} },
        orgMemberships: { none: {} },
      },
    })
  }

  return { ...updated, state: invitationState(updated) }
}

/**
 * §42 — the invited person accepts.
 *
 * Looked up by token hash, so the raw token in the link is never compared
 * against anything stored. The signed-in account's email must match the one
 * invited: without that check, anyone holding the link could join a team they
 * were never invited to.
 */
export async function acceptInvitation(user: Express.AuthenticatedUser, rawToken: string) {
  const row = await prisma.organisationInvitation.findUnique({
    where: { tokenHash: hashToken(rawToken) },
    select: {
      id: true,
      organisationId: true,
      email: true,
      orgRole: true,
      acceptedAt: true,
      revokedAt: true,
      expiresAt: true,
      organisation: { select: { id: true, name: true, deletedAt: true } },
    },
  })
  // An archived organisation's invitations are dead, as the invitation page
  // (`openInvitation` in auth.service.ts) already treats them.
  if (!row || row.organisation.deletedAt) throw new NotFoundError('Invitation')

  const state = invitationState(row)
  if (state === 'ACCEPTED') throw new ConflictError('That invitation has already been used')
  if (state === 'REVOKED') throw new ConflictError('That invitation was withdrawn')
  if (state === 'EXPIRED') throw new ConflictError('That invitation has expired')

  const account = await prisma.user.findUnique({
    where: { id: user.id },
    select: { email: true, role: true },
  })
  if (account && !CUSTOMER_SIDE_ROLES.includes(account.role)) {
    throw new ForbiddenError('A tester or staff account cannot join a customer team')
  }
  if (account?.email.toLowerCase() !== row.email.toLowerCase()) {
    /*
      Name the address, masked.

      The refusal itself is correct and stays — an invitation to one person
      must not be redeemable by another. What was wrong is that it did not say
      WHICH address, so somebody who signed up with their Google account
      instead of their work one had no way to work out what to do differently.
      Production logs show the same person hitting this six times in a row.

      Masked rather than plain because a link can be forwarded: the reader
      already holds the token, but that is not a reason to hand a third party
      a colleague's full address. `ku•••@corp.com` is enough to recognise an
      address you own and not enough to learn one you do not.
    */
    throw new ForbiddenError(
      `This invitation was sent to ${maskEmail(row.email)}. Sign in as that address to accept it.`,
    )
  }

  await prisma.$transaction([
    // Joining a team makes a customer, as the other two ways in do (the
    // immediate add in `inviteMemberOnce`, and `completeInvitation`): a USER
    // left as one sees none of the team's projects.
    ...(account?.role === Role.USER
      ? [prisma.user.update({ where: { id: user.id }, data: { role: Role.CUSTOMER } })]
      : []),
    prisma.organisationMember.upsert({
      where: { organisationId_userId: { organisationId: row.organisationId, userId: user.id } },
      create: {
        organisationId: row.organisationId,
        userId: user.id,
        orgRole: row.orgRole,
        invitedAt: new Date(),
        joinedAt: new Date(),
      },
      update: { joinedAt: new Date() },
    }),
    prisma.organisationInvitation.update({
      where: { id: row.id },
      data: { acceptedAt: new Date() },
    }),
  ])

  return {
    organisation: { id: row.organisation.id, name: row.organisation.name },
    orgRole: row.orgRole,
  }
}
