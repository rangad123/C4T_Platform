import type { Request, Response } from 'express'
import { param } from '../../lib/http.js'
import { recordAudit } from '../../lib/audit.js'
import { validatedQuery } from '../../middleware/validate.js'
import * as service from './testers.service.js'
import { isAdminSide } from '../../middleware/authorize.js'
import { projectScope } from '../../lib/access/scopes.js'
import type {
  ListTestersQuery,
  ListGlobalDevicesQuery,
  ListGlobalBrowsersQuery,
  AssignmentCandidatesQuery,
} from './testers.schema.js'

export async function discover(_req: Request, res: Response): Promise<void> {
  const result = await service.discoverTesters(
    validatedQuery<{
      page: number
      limit: number
      search?: string
      countryCode?: string
      skills?: string[]
    }>(res),
  )
  res.json({ data: result.items, meta: result.meta })
}

export async function discoverOne(req: Request, res: Response): Promise<void> {
  const tester = await service.getDiscoverableTester(param(req, 'id'))
  res.json({ data: tester })
}

/**
 * What this tester has done on the caller's own projects.
 *
 * The organisation scope comes from the caller's memberships, never from the
 * request — a client that could name the organisation could name someone
 * else's and read their project titles.
 */
export async function discoverEngagements(req: Request, res: Response): Promise<void> {
  /**
   * An admin-side caller has no organisation memberships, so scoping by them
   * would return nothing. They see every project this tester worked on —
   * which is what the rating flow on the admin tester record needs, since a
   * rating has to name a project the tester was actually on.
   */
  const organisationIds = isAdminSide(req.user!)
    ? null
    : await service.organisationIdsForUser(req.user!.id)
  const engagements = await service.getTesterEngagementsForOrganisation(
    param(req, 'id'),
    organisationIds,
    req.user!.id,
    organisationIds === null ? projectScope(req.user!) : {},
  )
  res.json({ data: engagements })
}

export async function list(_req: Request, res: Response): Promise<void> {
  const query = validatedQuery<ListTestersQuery>(res)
  const { items, meta } = await service.listTesters(query)
  res.json({ data: items, meta })
}

/**
 * Candidates for one build's roster.
 *
 * The build is resolved before the search runs so a `buildId` that does not
 * exist is a 404 rather than an empty tester list — an empty list reads as
 * "nobody matches your filters", which would be a lie, and would hide a
 * caller pointing at a build that was deleted underneath them.
 */
export async function assignmentCandidates(req: Request, res: Response): Promise<void> {
  const query = validatedQuery<AssignmentCandidatesQuery>(res)
  const { items, meta } = await service.listAssignmentCandidates(req.user!, query.buildId, query)
  res.json({ data: items, meta })
}

/** The message composer's recipient picker. Lean by design — see the service. */
export async function messageRecipients(_req: Request, res: Response): Promise<void> {
  const query = validatedQuery<ListTestersQuery>(res)
  const { items, meta } = await service.listMessageRecipients(query)
  res.json({ data: items, meta })
}

/** §18 Global Assets — every device across every tester. */
export async function listGlobalDevices(_req: Request, res: Response): Promise<void> {
  const query = validatedQuery<ListGlobalDevicesQuery>(res)
  const { items, meta } = await service.listGlobalDevices(query)
  res.json({ data: items, meta })
}

/** §18 Global Assets — every browser across every tester. */
export async function listGlobalBrowsers(_req: Request, res: Response): Promise<void> {
  const query = validatedQuery<ListGlobalBrowsersQuery>(res)
  const { items, meta } = await service.listGlobalBrowsers(query)
  res.json({ data: items, meta })
}

export async function getOne(req: Request, res: Response): Promise<void> {
  res.json({ data: await service.getTesterById(param(req, 'id')) })
}

export async function getMine(req: Request, res: Response): Promise<void> {
  res.json({ data: await service.getMyProfile(req.user!.id) })
}

export async function updateMine(req: Request, res: Response): Promise<void> {
  res.json({ data: await service.updateMyProfile(req.user!.id, req.body) })
}

export async function changeStatus(req: Request, res: Response): Promise<void> {
  const profile = await service.changeTesterStatus(
    req.user!,
    param(req, 'id'),
    req.body.status,
    req.body.reason,
  )
  await recordAudit({
    req,
    action: 'tester.status_changed',
    entityType: 'TesterProfile',
    entityId: param(req, 'id'),
    after: { status: req.body.status, reason: req.body.reason },
  })
  res.json({ data: profile })
}

export async function addDevice(req: Request, res: Response): Promise<void> {
  res.status(201).json({ data: await service.addDevice(req.user!.id, req.body) })
}

export async function updateDevice(req: Request, res: Response): Promise<void> {
  res.json({ data: await service.updateDevice(req.user!.id, param(req, 'deviceId'), req.body) })
}

export async function removeDevice(req: Request, res: Response): Promise<void> {
  await service.removeDevice(req.user!.id, param(req, 'deviceId'))
  res.status(204).send()
}

export async function addWorkHistory(req: Request, res: Response): Promise<void> {
  res.status(201).json({ data: await service.addWorkHistory(req.user!.id, req.body) })
}

export async function removeWorkHistory(req: Request, res: Response): Promise<void> {
  await service.removeWorkHistory(req.user!.id, param(req, 'workHistoryId'))
  res.status(204).send()
}

export async function setSkills(req: Request, res: Response): Promise<void> {
  res.json({ data: await service.setSkills(req.user!.id, req.body.skillIds) })
}

export async function setLanguages(req: Request, res: Response): Promise<void> {
  res.json({ data: await service.setLanguages(req.user!.id, req.body.languages) })
}

export async function acceptNda(req: Request, res: Response): Promise<void> {
  const result = await service.acceptNda(req.user!.id)
  await recordAudit({
    req,
    action: 'tester.nda_accepted',
    entityType: 'TesterProfile',
    entityId: result.id,
  })
  res.json({ data: result })
}

export async function setResume(req: Request, res: Response): Promise<void> {
  const { fileId } = req.body as { fileId: string }
  const result = await service.setResume(req.user!.id, fileId)
  await recordAudit({
    req,
    action: 'tester.resume_uploaded',
    entityType: 'TesterProfile',
    entityId: result.id,
    after: { fileId },
  })
  res.json({ data: result })
}

export async function setNdaDocument(req: Request, res: Response): Promise<void> {
  const { fileId } = req.body as { fileId: string }
  const result = await service.setNdaDocument(req.user!.id, fileId)
  // Audited separately from the click-through acceptance: returning a signed
  // document is a different legal act from ticking a box, and the trail has
  // to be able to tell them apart.
  await recordAudit({
    req,
    action: 'tester.nda_document_uploaded',
    entityType: 'TesterProfile',
    entityId: result.id,
    after: { fileId },
  })
  res.json({ data: result })
}
