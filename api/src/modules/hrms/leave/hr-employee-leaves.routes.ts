import { Router } from 'express'
import { param } from '../../../lib/http.js'
import { validate, validatedQuery } from '../../../middleware/validate.js'
import { hrAuthenticate, requireHrRole, HR_ADMIN_ROLES } from '../hr-auth.middleware.js'
import { recordHrAudit } from '../../../lib/hrms/hr-audit.js'
import * as service from './hr-leaves.service.js'
import {
  employeeIdParam,
  employeeLeaveRequestParam,
  financialYearQuery,
  decideLeaveRequestSchema,
  type FinancialYearQuery,
} from './hr-leaves.schema.js'

/**
 * The ADMIN side of Leaves — viewing a specific employee's balance/history,
 * deciding their pending requests and cancelling their leave, from that employee's own detail
 * page. Mirrors hr-salary.routes.ts's "mounted alongside hr-employees.routes.ts
 * at /hrms/employees" pattern; the employee's OWN apply/cancel routes live
 * in hr-leaves.routes.ts instead, since those act on the caller, not on a
 * `:id` param.
 */
export const hrEmployeeLeavesRouter = Router()

hrEmployeeLeavesRouter.use(hrAuthenticate, requireHrRole(...HR_ADMIN_ROLES))

hrEmployeeLeavesRouter.get(
  '/:id/leaves/balances',
  validate({ params: employeeIdParam, query: financialYearQuery }),
  async (req, res) => {
    const { financialYear } = validatedQuery<FinancialYearQuery>(res)
    res.json({ data: await service.getBalances(param(req, 'id'), financialYear) })
  },
)

hrEmployeeLeavesRouter.get(
  '/:id/leaves/requests',
  validate({ params: employeeIdParam }),
  async (req, res) => {
    res.json({ data: await service.listRequests(param(req, 'id')) })
  },
)

hrEmployeeLeavesRouter.post(
  '/:id/leaves/requests/:reqId/decide',
  validate({ params: employeeLeaveRequestParam, body: decideLeaveRequestSchema }),
  async (req, res) => {
    const request = await service.decideLeaveRequest(
      param(req, 'id'),
      param(req, 'reqId'),
      req.hrEmployee!.id,
      req.body.status,
    )
    // The service lets only a sole administrator decide their own leave.
    const selfApproval = param(req, 'id') === req.hrEmployee!.id
    await recordHrAudit({
      req,
      action: selfApproval ? 'hr.leave_request.self_approved' : 'hr.leave_request.decided',
      entityType: 'HrLeaveRequest',
      entityId: request.id,
      after: { status: request.status },
    })
    res.json({ data: request })
  },
)

/** HR cancels an employee's leave, including leave already taken (the employee cannot then). */
hrEmployeeLeavesRouter.post(
  '/:id/leaves/requests/:reqId/cancel',
  validate({ params: employeeLeaveRequestParam }),
  async (req, res) => {
    const request = await service.cancelLeaveRequestAsHr(
      param(req, 'id'),
      param(req, 'reqId'),
      req.hrEmployee!.id,
    )
    await recordHrAudit({
      req,
      action:
        param(req, 'id') === req.hrEmployee!.id
          ? 'hr.leave_request.self_cancelled'
          : 'hr.leave_request.cancelled',
      entityType: 'HrLeaveRequest',
      entityId: request.id,
      after: { status: request.status },
    })
    res.json({ data: request })
  },
)
