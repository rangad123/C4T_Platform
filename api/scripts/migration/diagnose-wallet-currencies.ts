import { PaymentMethod, PrismaClient, TransactionType } from '@prisma/client'

/**
 * Read-only: how many testers the one-wallet-per-currency rule (round 8)
 * affects. Reads the new database only (DATABASE_URL); never the legacy one.
 * Nothing is written and no tester is named — counts and sums only.
 *
 *   npx tsx scripts/migration/diagnose-wallet-currencies.ts
 *
 * It answers:
 *   1. How many testers have ledger rows in more than one currency.
 *   2. How much money sits in a wallet whose currency is not the one of the
 *      tester's payment details (they cannot request it after the change).
 *   3. How many open payout requests are in another currency than the
 *      payment details (still payable: a request keeps its own currency).
 *   4. How many rows the new checks would have refused: TDS on a non-payout
 *      row, and a counterparty who is not a tester.
 */

const prisma = new PrismaClient()
const INDIAN: PaymentMethod[] = [PaymentMethod.IND_BANK_ACCOUNT, PaymentMethod.PAYTM]
const major = (minor: bigint) => (Number(minor) / 100).toLocaleString('en-IN')

async function main(): Promise<void> {
  const [ledger, requests, accounts] = await Promise.all([
    prisma.transaction.groupBy({
      by: ['counterpartyId', 'currency', 'type'],
      where: {
        type: { in: [TransactionType.TESTER_EARNING, TransactionType.TESTER_PAYOUT] },
        counterpartyId: { not: null },
      },
      _sum: { amountMinor: true },
    }),
    prisma.payoutRequest.findMany({
      where: { fulfilledAt: null },
      select: { testerId: true, currency: true, amountMinor: true },
    }),
    prisma.paymentAccount.findMany({
      where: { status: 'ACTIVE' },
      select: { userId: true, paymentType: true },
    }),
  ])
  const paidIn = new Map(
    accounts.map((a) => [a.userId, INDIAN.includes(a.paymentType) ? 'INR' : 'USD']),
  )

  // Balance per tester and currency: credits minus payouts (TDS included).
  const balance = new Map<string, bigint>()
  const currencies = new Map<string, Set<string>>()
  for (const g of ledger) {
    const id = g.counterpartyId!
    const key = `${id}|${g.currency}`
    const sign = g.type === TransactionType.TESTER_EARNING ? 1n : -1n
    balance.set(key, (balance.get(key) ?? 0n) + sign * (g._sum.amountMinor ?? 0n))
    currencies.set(id, (currencies.get(id) ?? new Set()).add(g.currency))
  }

  const multi = [...currencies.values()].filter((s) => s.size > 1).length
  console.log(`Testers with ledger rows: ${currencies.size}`)
  console.log(`  with rows in more than one currency: ${multi}`)

  const stranded = new Map<string, { testers: Set<string>; minor: bigint }>()
  let noDetails = 0
  for (const [key, minor] of balance) {
    if (minor <= 0n) continue
    const [id, currency] = key.split('|') as [string, string]
    const own = paidIn.get(id)
    if (!own) {
      noDetails += 1
      continue
    }
    if (own === currency) continue
    const s = stranded.get(currency) ?? { testers: new Set<string>(), minor: 0n }
    s.testers.add(id)
    s.minor += minor
    stranded.set(currency, s)
  }
  console.log('\nPositive balances in another currency than the payment details:')
  if (stranded.size === 0) console.log('  none')
  for (const [currency, s] of stranded) {
    console.log(`  ${currency}: ${s.testers.size} testers, ${major(s.minor)} in total`)
  }
  console.log(`Positive balances of testers with no payment details (any currency): ${noDetails}`)

  const mismatchedRequests = requests.filter((r) => {
    const own = paidIn.get(r.testerId)
    return own !== undefined && own !== r.currency
  })
  console.log(
    `\nOpen payout requests: ${requests.length}; in another currency than the payment details: ${mismatchedRequests.length}`,
  )

  const [tdsOffPayout, nonTesterCounterparty] = await Promise.all([
    prisma.transaction.count({
      where: { type: { not: TransactionType.TESTER_PAYOUT }, tdsAmountMinor: { gt: 0n } },
    }),
    prisma.transaction.count({
      where: { counterpartyId: { not: null }, counterparty: { role: { not: 'TESTER' } } },
    }),
  ])
  console.log(`\nRows with TDS that are not payouts (the wallet ignores it): ${tdsOffPayout}`)
  console.log(`Rows whose counterparty is not a tester account: ${nonTesterCounterparty}`)
}

main()
  .catch((error: unknown) => {
    console.error(error)
    process.exitCode = 1
  })
  .finally(async () => {
    await prisma.$disconnect()
  })
