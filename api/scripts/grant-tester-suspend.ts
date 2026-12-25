import { prisma } from '../src/lib/prisma.js'
import { grantSuspendToVerifiers } from '../src/lib/access/suspend-grant.js'

/**
 * Gives `tester.suspend` to every holder of `tester.verify` who lacks it, so
 * nobody loses suspending and reinstating testers after round 8 split the two
 * (owner decision, round 8 question 11). Run it once, after the round 8 code is
 * deployed and the API has started (the start syncs the permission catalogue).
 *
 *   npx tsx scripts/grant-tester-suspend.ts           # prints who would get it
 *   npx tsx scripts/grant-tester-suspend.ts --apply   # grants it
 *
 * Uses DATABASE_URL. Safe to run again: a second run finds nobody.
 */
async function main(): Promise<void> {
  const apply = process.argv.includes('--apply')
  const people = await grantSuspendToVerifiers(prisma, apply)

  console.log(`Holders of tester.verify without tester.suspend: ${people.length}`)
  for (const person of people) console.log(`  ${person.email} (${person.id})`)
  if (people.length === 0) return
  console.log(
    apply ? 'Granted tester.suspend to each of them.' : 'Dry run: nothing written. Add --apply.',
  )
}

main()
  .catch((error: unknown) => {
    console.error(error)
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())
