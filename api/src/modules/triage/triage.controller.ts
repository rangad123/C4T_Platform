import type { Request, Response } from 'express'
import { param } from '../../lib/http.js'
import { recordAudit } from '../../lib/audit.js'
import { validatedQuery } from '../../middleware/validate.js'
import * as service from './triage.service.js'
import { chooseAiKey, getAiKeys, getState as readState, startProjectTriage } from './state/index.js'
import { getSummary } from './state/summary.js'
import type {
  AssigneesQuery,
  InsightsQuery,
  StateQuery,
  ListIssuesQuery,
  ReportQuery,
} from './triage.schema.js'

export async function listIssues(req: Request, res: Response): Promise<void> {
  const { items, meta } = await service.listIssues(req.user!, validatedQuery<ListIssuesQuery>(res))
  res.json({ data: items, meta })
}

export async function getIssue(req: Request, res: Response): Promise<void> {
  res.json({ data: await service.getIssue(req.user!, param(req, 'id')) })
}

export async function getInsights(req: Request, res: Response): Promise<void> {
  res.json({
    data: await service.getInsights(req.user!, validatedQuery<InsightsQuery>(res).projectId),
  })
}

export async function getReport(req: Request, res: Response): Promise<void> {
  res.json({ data: await service.getReport(req.user!, validatedQuery<ReportQuery>(res)) })
}

export async function listAssignees(req: Request, res: Response): Promise<void> {
  res.json({
    data: await service.listAssignees(req.user!, validatedQuery<AssigneesQuery>(res).projectId),
  })
}

export async function decide(req: Request, res: Response): Promise<void> {
  const id = param(req, 'id')
  const detail = await service.applyDecision(req.user!, id, req.body)
  await recordAudit({
    req,
    action: `triage.${String(req.body.action).toLowerCase()}`,
    entityType: 'TriageIssue',
    entityId: id,
    after: req.body,
  })
  res.json({ data: detail })
}

export async function getBug(req: Request, res: Response): Promise<void> {
  res.json({ data: await service.getBugTriage(req.user!, param(req, 'bugId')) })
}

export async function getState(req: Request, res: Response): Promise<void> {
  res.json({
    data: await readState(req.user!, validatedQuery<StateQuery>(res).projectId),
  })
}

export async function getTriageSummary(req: Request, res: Response): Promise<void> {
  res.json({ data: await getSummary(req.user!, validatedQuery<StateQuery>(res).projectId) })
}

export async function aiKeys(req: Request, res: Response): Promise<void> {
  res.json({ data: await getAiKeys(req.user!, validatedQuery<StateQuery>(res).projectId) })
}

export async function chooseKey(req: Request, res: Response): Promise<void> {
  await chooseAiKey(req.user!, req.body.projectId, req.body.keyId)
  res.status(204).end()
}

export async function start(req: Request, res: Response): Promise<void> {
  const result = await startProjectTriage(req.user!, req.body)
  await recordAudit({
    req,
    action: 'triage.start',
    entityType: 'Project',
    entityId: req.body.projectId,
    after: { ...req.body, ...result },
  })
  res.status(202).json({ data: result })
}

export async function analyse(req: Request, res: Response): Promise<void> {
  const id = param(req, 'id')
  const run = await service.startAnalysis(req.user!, id)
  await recordAudit({
    req,
    action: 'triage.analyse',
    entityType: 'TriageIssue',
    entityId: id,
    after: { runId: run.id },
  })
  res.status(202).json({ data: run })
}

export async function getRun(req: Request, res: Response): Promise<void> {
  res.json({ data: await service.getRun(req.user!, param(req, 'id')) })
}
