import { OrganisationStatus, OrgMemberRole, Role, type Prisma } from '@prisma/client'
import { ForbiddenError } from '../errors.js'
import { prisma } from '../prisma.js'

/** The accounts a customer team is made of; testers and platform staff stay out of it. */
export const CUSTOMER_SIDE_ROLES: readonly Role[] = [Role.CUSTOMER, Role.USER]

/**
 * A team row that still stands for someone on the team: an open account on the
 * customer side. A row left behind on a closed account, or on a tester or member
 * of staff by a role change, opens nothing (`projectRelations`, `assertOrgAccess`),
 * so it is told nothing and counts as no owner either.
 */
export const LIVE_TEAM_ROW = {
  user: { deletedAt: null, role: { in: [...CUSTOMER_SIDE_ROLES] } },
} satisfies Prisma.OrganisationMemberWhereInput

/** The organisation's owners who are told about its projects, bugs and test results. */
export async function teamOwnerIds(organisationId: string): Promise<string[]> {
  const owners = await prisma.organisationMember.findMany({
    where: { organisationId, orgRole: OrgMemberRole.OWNER, ...LIVE_TEAM_ROW },
    select: { userId: true },
  })
  return owners.map((o) => o.userId)
}

/**
 * A suspended organisation's own people start nothing new: no project, no
 * submission, no invitation. Everything already running goes on, and staff
 * acting for the organisation are not held to this, so callers ask it for the
 * customer side only.
 */
export async function assertNotSuspended(organisationId: string): Promise<void> {
  const org = await prisma.organisation.findUnique({
    where: { id: organisationId },
    select: { status: true },
  })
  if (org?.status === OrganisationStatus.SUSPENDED) {
    // The website looks for "organisation is suspended" in this sentence (web/src/lib/suspended-organisation.ts).
    throw new ForbiddenError(
      'Your organisation is suspended, so you cannot create or submit projects or invite people. Contact your account manager.',
    )
  }
}
