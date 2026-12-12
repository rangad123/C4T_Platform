import { type TriageRecommendationKind, TriageReviewState, TriageSource } from '@prisma/client'
import { ConflictError, NotFoundError } from '../../../lib/errors.js'
import { prisma } from '../../../lib/prisma.js'
import { analysisOutputSchema, type AnalysisInput, type AnalysisOutput } from '../triage.types.js'
import { verifiedItems } from './evidence.js'

/**
 * Saves one analysis as PROPOSED recommendations of `runId`: each with its value, rationale, checked
 * evidence, confidence, model and prompt version. Items whose evidence is not in `input` are dropped.
 * Every older PROPOSED row of the target becomes SUPERSEDED, also of kinds this answer leaves out; ACCEPTED/REJECTED
 * are never touched.
 * Returns how many were stored.
 */
export async function storeRecommendations(
  runId: string,
  input: AnalysisInput,
  out: AnalysisOutput,
  meta: { model: string; promptVersion: string },
): Promise<number> {
  const checked = analysisOutputSchema.parse(out)
  const run = await prisma.triageRun.findUnique({
    where: { id: runId },
    select: { projectId: true },
  })
  if (!run) throw new NotFoundError('Triage run')
  if (run.projectId !== input.projectId)
    throw new ConflictError('This analysis belongs to another project, so it was not saved.')
  // Issue-level when there is an issue; a lone report otherwise.
  const target = input.issueId
    ? { issueId: input.issueId, bugId: null }
    : input.reports.length === 1
      ? { issueId: null, bugId: input.reports[0]!.bugId }
      : null
  if (!target)
    throw new ConflictError('An analysis without an issue must be about exactly one report.')
  const owner = target.issueId
    ? await prisma.triageIssue.findUnique({
        where: { id: target.issueId },
        select: { projectId: true },
      })
    : await prisma.bug.findUnique({ where: { id: target.bugId! }, select: { projectId: true } })
  if (owner?.projectId !== input.projectId)
    throw new ConflictError('This analysis belongs to another project, so it was not saved.')

  const items = verifiedItems(input, checked)
  if (!items.length) return 0
  await prisma.$transaction([
    prisma.triageRecommendation.updateMany({
      where: {
        projectId: input.projectId,
        ...(target.issueId ? { issueId: target.issueId } : { bugId: target.bugId, issueId: null }),
        // Every kind, not only the returned ones: a value the new answer leaves out is cleared (owner).
        state: TriageReviewState.PROPOSED,
      },
      data: { state: TriageReviewState.SUPERSEDED },
    }),
    prisma.triageRecommendation.createMany({
      data: items.map((i) => ({
        projectId: input.projectId,
        ...target,
        runId,
        kind: i.kind as TriageRecommendationKind,
        value: i.value,
        rationale: i.rationale,
        evidence: i.evidence,
        confidence: i.confidence,
        source: TriageSource.AI,
        model: meta.model,
        promptVersion: meta.promptVersion,
      })),
    }),
  ])
  return items.length
}
