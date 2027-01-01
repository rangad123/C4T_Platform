/**
 * Run with `npx tsx --test tests/hrms-dates.test.ts`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { currentFinancialYear, holidayYearOptions, nowInIndia } from '@/lib/hrms/financial-year'

// The server runs in UTC. On a laptop in India the local day is already
// India's, so a regression to the local day would pass unpinned.
process.env.TZ = 'UTC'

// 01:30 on 1 April 2027 in India; still 31 March in UTC.
const earlyFirstOfApril = new Date('2027-03-31T20:00:00.000Z')

test("reads India's calendar day, not the server's", () => {
  const today = nowInIndia(earlyFirstOfApril)
  assert.equal(today.getFullYear(), 2027)
  assert.equal(today.getMonth() + 1, 4)
  assert.equal(today.getDate(), 1)
})

test('the new financial year starts at midnight in India', () => {
  assert.equal(currentFinancialYear(earlyFirstOfApril), '2027-2028')
})

test("offers next year's holiday list in December", () => {
  const options = holidayYearOptions(new Date('2026-12-24T06:00:00.000Z'))
  assert.equal(options[0], '2027')
  assert.ok(options.includes('2026'))
})

test('moves to the new year at midnight in India on 1 January', () => {
  // 01:30 on 1 January 2027 in India.
  const options = holidayYearOptions(new Date('2026-12-31T20:00:00.000Z'))
  assert.equal(options[0], '2028')
  assert.equal(options[1], '2027')
})
