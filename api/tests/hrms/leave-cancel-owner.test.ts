import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ findUnique: vi.fn(), update: vi.fn() }))

vi.mock('../../src/lib/prisma.js', () => ({ prisma: { hrLeaveRequest: mocks } }))

import { cancelLeaveRequest } from '../../src/modules/hrms/leave/hr-leaves.service.js'
import { NotFoundError } from '../../src/lib/errors.js'

describe('cancelLeaveRequest', () => {
  beforeEach(() => {
    mocks.findUnique.mockReset()
    mocks.update.mockReset()
  })

  it("answers someone else's request exactly like a missing one", async () => {
    mocks.findUnique.mockResolvedValue({ id: 'req-1', employeeId: 'emp-owner', status: 'PENDING' })
    const theirs = cancelLeaveRequest('emp-other', 'req-1')
    await expect(theirs).rejects.toBeInstanceOf(NotFoundError)

    mocks.findUnique.mockResolvedValue(null)
    await expect(cancelLeaveRequest('emp-other', 'req-missing')).rejects.toBeInstanceOf(
      NotFoundError,
    )
    expect(mocks.update).not.toHaveBeenCalled()
  })
})
