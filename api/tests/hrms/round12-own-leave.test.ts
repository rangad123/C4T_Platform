import { beforeEach, describe, expect, it } from 'vitest'
import { HrEmployeeStatus, HrLeaveRequestStatus, HrRole } from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { hashPassword } from '../../src/lib/password.js'
import { resetDatabase } from '../helpers/fixtures.js'
import { anon } from '../helpers/client.js'
import { login } from '../../src/modules/hrms/auth/hr-auth.service.js'

/** A sole HR administrator may approve their own leave; with a second one, nobody may. */

const PASSWORD = 'Right-Password-2026'

let seq = 0
async function employee(role: HrRole, more: { status?: HrEmployeeStatus; deletedAt?: Date } = {}) {
  seq += 1
  return prisma.hrEmployee.create({
    data: {
      employeeCode: `R12-${seq}`,
      firstName: `Person${seq}`,
      lastName: 'Test',
      email: `r12-${seq}@test.local`,
      passwordHash: await hashPassword(PASSWORD),
      role,
      joiningDate: new Date('2024-01-01'),
      ...more,
    },
    select: { id: true, email: true },
  })
}

async function signedIn(role: HrRole) {
  const person = await employee(role)
  const { tokens } = await login({ email: person.email, password: PASSWORD }, {})
  return { ...person, auth: `Bearer ${tokens.accessToken}` }
}

async function pendingLeave(employeeId: string) {
  const type = await prisma.hrLeaveType.upsert({
    where: { name: 'Casual' },
    create: { name: 'Casual', defaultAnnualDays: 12 },
    update: {},
    select: { id: true },
  })
  return prisma.hrLeaveRequest.create({
    data: {
      employeeId,
      leaveTypeId: type.id,
      startDate: new Date('2027-03-01'),
      endDate: new Date('2027-03-02'),
      days: 2,
      status: HrLeaveRequestStatus.PENDING,
    },
    select: { id: true },
  })
}

type Admin = Awaited<ReturnType<typeof signedIn>>
const decide = (admin: Admin, employeeId: string, leaveId: string, status: string) =>
  anon()
    .post(`/v1/hrms/employees/${employeeId}/leaves/requests/${leaveId}/decide`)
    .set('authorization', admin.auth)
    .send({ status })
const ownApproval = (who: Admin) =>
  anon().get('/v1/hrms/leaves/own-approval').set('authorization', who.auth)
const statusOf = async (id: string) =>
  (await prisma.hrLeaveRequest.findUniqueOrThrow({ where: { id } })).status
const auditActions = async (entityId: string) =>
  (await prisma.hrAuditLog.findMany({ where: { entityId } })).map((row) => [
    row.action,
    row.actorId,
  ])

beforeEach(async () => {
  await resetDatabase()
})

describe('an HR administrator’s own leave', () => {
  it('a sole administrator approves it, recorded as a self-approval', async () => {
    const admin = await signedIn(HrRole.ADMIN)
    // None of these can approve leave.
    await employee(HrRole.EMPLOYEE)
    await employee(HrRole.ACCOUNT_MANAGER)
    await employee(HrRole.ADMIN, { status: HrEmployeeStatus.RESIGNED })
    await employee(HrRole.ADMIN, { deletedAt: new Date() })
    const leave = await pendingLeave(admin.id)

    expect((await ownApproval(admin)).body.data).toEqual({ allowed: true })
    const res = await decide(admin, admin.id, leave.id, 'APPROVED')
    expect(res.status).toBe(200)
    expect(res.body.data.decidedBy.id).toBe(admin.id)
    expect(await statusOf(leave.id)).toBe(HrLeaveRequestStatus.APPROVED)
    expect(await auditActions(leave.id)).toEqual([['hr.leave_request.self_approved', admin.id]])
  })

  it('a sole administrator cannot reject it, and is told to cancel it', async () => {
    const admin = await signedIn(HrRole.ADMIN)
    const leave = await pendingLeave(admin.id)
    const res = await decide(admin, admin.id, leave.id, 'REJECTED')
    expect(res.status).toBe(403)
    expect(res.body.error.message).toMatch(/Cancel it/)
    expect(await statusOf(leave.id)).toBe(HrLeaveRequestStatus.PENDING)
  })

  it('is refused as soon as a second administrator exists, who can then decide it', async () => {
    const admin = await signedIn(HrRole.ADMIN)
    const leave = await pendingLeave(admin.id)
    expect((await ownApproval(admin)).body.data).toEqual({ allowed: true })

    const second = await signedIn(HrRole.ADMIN)
    expect((await ownApproval(admin)).body.data).toEqual({ allowed: false })
    const res = await decide(admin, admin.id, leave.id, 'APPROVED')
    expect(res.status).toBe(403)
    expect(res.body.error.message).toMatch(/Another HR administrator/)
    expect(await statusOf(leave.id)).toBe(HrLeaveRequestStatus.PENDING)
    expect(await auditActions(leave.id)).toEqual([])

    expect((await decide(second, admin.id, leave.id, 'APPROVED')).status).toBe(200)
    expect(await auditActions(leave.id)).toEqual([['hr.leave_request.decided', second.id]])
  })

  it('a sole administrator cancels it even after it started; with a second one it is refused', async () => {
    const admin = await signedIn(HrRole.ADMIN)
    const taken = async () => {
      const { id } = await pendingLeave(admin.id)
      await prisma.hrLeaveRequest.update({
        where: { id },
        data: {
          status: HrLeaveRequestStatus.APPROVED,
          startDate: new Date('2026-01-05'),
          endDate: new Date('2026-01-06'),
        },
      })
      return id
    }
    const cancel = (id: string) =>
      anon()
        .post(`/v1/hrms/employees/${admin.id}/leaves/requests/${id}/cancel`)
        .set('authorization', admin.auth)
    const first = await taken()
    expect((await cancel(first)).status).toBe(200)
    expect(await statusOf(first)).toBe(HrLeaveRequestStatus.CANCELLED)
    expect(await auditActions(first)).toEqual([['hr.leave_request.self_cancelled', admin.id]])

    await employee(HrRole.ADMIN)
    const second = await taken()
    const refused = await cancel(second)
    expect(refused.status).toBe(403)
    expect(refused.body.error.message).toMatch(/Another HR administrator/)
    expect(await statusOf(second)).toBe(HrLeaveRequestStatus.APPROVED)
  })

  it('an employee may not ask whether they could approve their own leave', async () => {
    const person = await signedIn(HrRole.EMPLOYEE)
    expect((await ownApproval(person)).status).toBe(403)
  })
})
