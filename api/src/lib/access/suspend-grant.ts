import type { PrismaClient } from '@prisma/client'
import { PERMISSIONS } from '../../config/permissions.js'

/**
 * Round 8 split suspending and reinstating a tester out of `tester.verify`
 * into `tester.suspend`. So that nobody loses what they could do before, every
 * holder of `tester.verify` who lacks `tester.suspend` is given it (owner
 * decision, round 8 question 11). Run once, by hand, through
 * scripts/grant-tester-suspend.ts.
 *
 * Returns the people who lack it. Writes only with `apply`, and is safe to
 * run again: a second run finds nobody.
 */
export async function grantSuspendToVerifiers(
  client: Pick<PrismaClient, 'permission' | 'userPermission'>,
  apply: boolean,
): Promise<{ id: string; email: string }[]> {
  const suspend = await client.permission.findUnique({
    where: { code: PERMISSIONS.TESTER_SUSPEND },
    select: { id: true },
  })
  if (!suspend) {
    throw new Error(
      `No ${PERMISSIONS.TESTER_SUSPEND} row yet: start the API once (it syncs the catalogue).`,
    )
  }

  const missing = await client.userPermission.findMany({
    where: {
      permission: { code: PERMISSIONS.TESTER_VERIFY },
      user: { permissions: { none: { permissionId: suspend.id } } },
    },
    select: { user: { select: { id: true, email: true } } },
    orderBy: { user: { email: 'asc' } },
  })
  const people = missing.map((row) => row.user)

  if (apply && people.length > 0) {
    await client.userPermission.createMany({
      data: people.map((person) => ({ userId: person.id, permissionId: suspend.id })),
      skipDuplicates: true,
    })
  }
  return people
}
