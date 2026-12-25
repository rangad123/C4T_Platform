import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { scheduleSchema } from '../../src/modules/blog/blog-posts.schema.js'

/**
 * Owner decision r9-27: the blog form's schedule time has no zone (a
 * `datetime-local` value), and it is read as India time. The server runs in
 * UTC, so the test does too.
 */
let zone: string | undefined
beforeEach(() => {
  zone = process.env.TZ
  process.env.TZ = 'UTC'
})
afterEach(() => {
  if (zone === undefined) delete process.env.TZ
  else process.env.TZ = zone
})

describe('the blog schedule time', () => {
  it('reads a time with no zone as India time', () => {
    const { scheduledAt } = scheduleSchema.parse({ scheduledAt: '2027-01-10T18:00' })
    expect(scheduledAt.toISOString()).toBe('2027-01-10T12:30:00.000Z')
    const withSeconds = scheduleSchema.parse({ scheduledAt: '2027-01-10T18:00:30' })
    expect(withSeconds.scheduledAt.toISOString()).toBe('2027-01-10T12:30:30.000Z')
  })

  it('keeps an instant that names its zone', () => {
    const { scheduledAt } = scheduleSchema.parse({ scheduledAt: '2027-01-10T18:00:00.000Z' })
    expect(scheduledAt.toISOString()).toBe('2027-01-10T18:00:00.000Z')
    const offset = scheduleSchema.parse({ scheduledAt: '2027-01-10T18:00+01:00' })
    expect(offset.scheduledAt.toISOString()).toBe('2027-01-10T17:00:00.000Z')
  })

  it('still refuses a value that is not a time', () => {
    expect(scheduleSchema.safeParse({ scheduledAt: 'tomorrow' }).success).toBe(false)
  })
})
