import { Router } from 'express'
import { Role } from '@prisma/client'
import { authenticate } from '../../middleware/authenticate.js'
import { requireAnyPermission, requirePermission, requireRole } from '../../middleware/authorize.js'
import { validate } from '../../middleware/validate.js'
import { PERMISSIONS } from '../../config/permissions.js'
import * as controller from './testers.controller.js'
import {
  listTestersQuery,
  updateTesterProfileSchema,
  changeTesterStatusSchema,
  deviceSchema,
  skillsSchema,
  languagesSchema,
  acceptNdaSchema,
  ndaDocumentSchema,
  workHistorySchema,
  listGlobalDevicesQuery,
  listGlobalBrowsersQuery,
  testerIdParam,
  deviceIdParam,
  workHistoryIdParam,
  discoverTestersQuery,
  assignmentCandidatesQuery,
} from './testers.schema.js'

export const testersRouter = Router()

testersRouter.use(authenticate)

/**
 * Who could be put on this build, and where each of them already stands on it.
 *
 * Declared before `/:id` for the same reason `/discover` is — otherwise
 * "assignment-candidates" is read as a tester id.
 *
 * Guarded with exactly the permission `POST /projects/:id/assignments` uses.
 * Discovery and the act it leads to must agree about who may do it: a picker
 * that lists people the caller cannot actually assign is a worse failure than
 * no picker, because it only refuses at the end.
 */
testersRouter.get(
  '/assignment-candidates',
  requirePermission(PERMISSIONS.PROJECT_ASSIGN),
  validate({ query: assignmentCandidatesQuery }),
  controller.assignmentCandidates,
)

/**
 * Who a message could be addressed to.
 *
 * Declared before `/:id` for the same reason as its neighbours. Gated on
 * `communication.write`, not `tester.read`: this list exists to be messaged,
 * so the permission that matches is the one for sending — someone who may
 * read tester records but not write communications has no business paging
 * through the crowd from the composer.
 */
testersRouter.get(
  '/message-recipients',
  requirePermission(PERMISSIONS.COMMUNICATION_WRITE),
  validate({ query: listTestersQuery }),
  controller.messageRecipients,
)

/**
 * §44 — customers browse the crowd. Declared before the admin-gated `/:id`
 * routes so "discover" is never read as a tester id, and role-gated rather
 * than permission-gated because a customer holds no permissions.
 */
testersRouter.get(
  '/discover',
  requireRole(Role.CUSTOMER, Role.ADMIN, Role.SUB_ADMIN),
  validate({ query: discoverTestersQuery }),
  controller.discover,
)

testersRouter.get(
  '/discover/:id',
  requireRole(Role.CUSTOMER, Role.ADMIN, Role.SUB_ADMIN),
  validate({ params: testerIdParam }),
  controller.discoverOne,
)

/**
 * This tester's engagement history, scoped to what the caller may see.
 *
 * A customer gets work done on their OWN projects — the scope is their
 * organisation memberships. An admin-side caller has no such memberships, so
 * scoping by them would return nothing; they get every project instead,
 * which is what rating from the admin tester record needs, since a rating
 * always names a project the tester was actually on.
 *
 * The distinction lives in the controller, not here, because "no
 * organisations" and "all organisations" must never be the same value.
 */
testersRouter.get(
  '/discover/:id/engagements',
  requireRole(Role.CUSTOMER, Role.ADMIN, Role.SUB_ADMIN),
  validate({ params: testerIdParam }),
  controller.discoverEngagements,
)

// ─── Tester self-service (§2.3 "Manage their tester profile") ────────────────
// Declared before "/:id" so "me" is never parsed as an id.

const me = Router()
me.use(requireRole(Role.TESTER))
me.get('/', controller.getMine)
me.patch('/', validate({ body: updateTesterProfileSchema }), controller.updateMine)
me.post('/devices', validate({ body: deviceSchema }), controller.addDevice)
me.patch(
  '/devices/:deviceId',
  validate({ params: deviceIdParam, body: deviceSchema }),
  controller.updateDevice,
)
me.delete('/devices/:deviceId', validate({ params: deviceIdParam }), controller.removeDevice)
me.post('/work-history', validate({ body: workHistorySchema }), controller.addWorkHistory)
me.delete(
  '/work-history/:workHistoryId',
  validate({ params: workHistoryIdParam }),
  controller.removeWorkHistory,
)
me.put('/skills', validate({ body: skillsSchema }), controller.setSkills)
me.put('/languages', validate({ body: languagesSchema }), controller.setLanguages)
me.post('/nda', validate({ body: acceptNdaSchema }), controller.acceptNda)
me.post('/nda/document', validate({ body: ndaDocumentSchema }), controller.setNdaDocument)
// Same body as the NDA document: the id of a file the tester just uploaded.
me.post('/resume', validate({ body: ndaDocumentSchema }), controller.setResume)

testersRouter.use('/me', me)

// ─── Admin: crowd tester management (§2.2) ───────────────────────────────────

testersRouter.get(
  '/',
  requirePermission(PERMISSIONS.TESTER_READ),
  validate({ query: listTestersQuery }),
  controller.list,
)

/**
 * §18 Global Assets — every device (and, filtered, every recorded browser)
 * across every tester. Declared before "/:id" so "devices" is never parsed
 * as an id.
 */
testersRouter.get(
  '/devices',
  requirePermission(PERMISSIONS.TESTER_READ),
  validate({ query: listGlobalDevicesQuery }),
  controller.listGlobalDevices,
)

/** Declared before "/:id" too, for the same reason as "/devices". */
testersRouter.get(
  '/browsers',
  requirePermission(PERMISSIONS.TESTER_READ),
  validate({ query: listGlobalBrowsersQuery }),
  controller.listGlobalBrowsers,
)

testersRouter.get(
  '/:id',
  requirePermission(PERMISSIONS.TESTER_READ),
  validate({ params: testerIdParam }),
  controller.getOne,
)

/**
 * Verification and suspension are separate permissions on one endpoint. The
 * route lets either through; `changeTesterStatus` then requires
 * `tester.suspend` for a move into or out of SUSPENDED and `tester.verify`
 * for every other move.
 */
testersRouter.patch(
  '/:id/status',
  requireAnyPermission(PERMISSIONS.TESTER_VERIFY, PERMISSIONS.TESTER_SUSPEND),
  validate({ params: testerIdParam, body: changeTesterStatusSchema }),
  controller.changeStatus,
)
