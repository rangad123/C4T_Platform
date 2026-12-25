import { OrgMemberRole, PrismaClient, Role } from '@prisma/client'

/**
 * Read-only: customer-team rows held by accounts that are not customer-side
 * (role not CUSTOMER or USER), asked for by the round 9 access lane before it
 * ships. Since that round such a row grants nothing (relations.ts), so these
 * people lose that team's access, and a team whose only owner rows are of this
 * kind has no working owner left.
 *
 * Reads DATABASE_URL only. Nothing is written and nobody is named: counts only.
 * There is no --apply; it has nothing to apply.
 *
 *   npx tsx scripts/migration/diagnose-team-rows-on-staff.ts
 *
 * The same first number as the lane's query:
 *   select count(*) from organisation_members m join users u on u.id = m.user_id
 *   where u.role not in ('CUSTOMER','USER')
 */

const prisma = new PrismaClient()
const CUSTOMER_SIDE: Role[] = [Role.CUSTOMER, Role.USER]

async function main(): Promise<void> {
  const rows = await prisma.organisationMember.findMany({
    where: { user: { role: { notIn: CUSTOMER_SIDE } } },
    select: {
      orgRole: true,
      organisationId: true,
      user: { select: { role: true, deletedAt: true } },
      organisation: { select: { deletedAt: true } },
    },
  })

  console.log(`Team rows on accounts that are not CUSTOMER or USER: ${rows.length}`)
  const byRole = new Map<string, number>()
  for (const row of rows) {
    const key = `${row.user.role} ${row.orgRole}`
    byRole.set(key, (byRole.get(key) ?? 0) + 1)
  }
  for (const [key, count] of [...byRole].sort()) console.log(`  ${key}: ${count}`)
  console.log(`  of which on a closed account: ${rows.filter((r) => r.user.deletedAt).length}`)
  console.log(
    `  of which on an archived organisation: ${rows.filter((r) => r.organisation.deletedAt).length}`,
  )

  // Live teams with no live customer-side owner, where one of these rows is an owner.
  const ownerOrgs = [
    ...new Set(
      rows
        .filter((r) => r.orgRole === OrgMemberRole.OWNER && !r.organisation.deletedAt)
        .map((r) => r.organisationId),
    ),
  ]
  const withRealOwner = ownerOrgs.length
    ? await prisma.organisationMember.groupBy({
        by: ['organisationId'],
        where: {
          organisationId: { in: ownerOrgs },
          orgRole: OrgMemberRole.OWNER,
          user: { role: { in: CUSTOMER_SIDE }, deletedAt: null },
        },
      })
    : []
  console.log(
    `\nLive teams owned only through such rows (no working owner left): ${
      ownerOrgs.length - withRealOwner.length
    }`,
  )
}

main()
  .catch((error: unknown) => {
    console.error(error)
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())
