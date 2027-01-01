import { OrgMemberRole, Role, type Prisma } from '@prisma/client'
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
