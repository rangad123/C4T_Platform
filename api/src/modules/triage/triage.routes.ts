import { Router } from 'express'
import { authenticate } from '../../middleware/authenticate.js'
import { validate } from '../../middleware/validate.js'
import * as controller from './triage.controller.js'
import {
  aiKeyBody,
  analyseBody,
  assigneesQuery,
  bugIdParam,
  decisionInputSchema,
  idParam,
  insightsQuery,
  listIssuesQuery,
  reportQuery,
  startBody,
  stateQuery,
} from './triage.schema.js'

/**
 * Bug triage. Like bugs, access is relationship-based and decided in the
 * service (project isolation, testers get 404, platform-only decisions get
 * 403), so the routes carry authentication only.
 */
export const triageRouter = Router()

triageRouter.use(authenticate)

triageRouter.get('/issues', validate({ query: listIssuesQuery }), controller.listIssues)
// No id-format check on the read: an id that cannot exist is just not found (404), not a 422.
triageRouter.get('/issues/:id', controller.getIssue)
triageRouter.get('/insights', validate({ query: insightsQuery }), controller.getInsights)
triageRouter.get('/state', validate({ query: stateQuery }), controller.getState)
triageRouter.get('/summary', validate({ query: stateQuery }), controller.getTriageSummary)
triageRouter.get('/ai-keys', validate({ query: stateQuery }), controller.aiKeys)
triageRouter.post('/ai-key', validate({ body: aiKeyBody }), controller.chooseKey)
triageRouter.post('/start', validate({ body: startBody }), controller.start)
triageRouter.get('/report', validate({ query: reportQuery }), controller.getReport)
triageRouter.get('/assignees', validate({ query: assigneesQuery }), controller.listAssignees)
triageRouter.post(
  '/issues/:id/decisions',
  validate({ params: idParam, body: decisionInputSchema }),
  controller.decide,
)
triageRouter.post(
  '/issues/:id/analyse',
  validate({ params: idParam, body: analyseBody }),
  controller.analyse,
)
triageRouter.get('/bugs/:bugId', validate({ params: bugIdParam }), controller.getBug)
triageRouter.get('/runs/:id', validate({ params: idParam }), controller.getRun)
