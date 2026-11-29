import type {
  EvidenceRef,
  ImpactView,
  InvestigationPlan,
  MissingInfoCode,
  PlanParts,
  RecommendationView,
} from '../triage.types.js'

/**
 * Investigation assistant (P2D, PHASE_2_DESIGN §4). Pure: it only assembles
 * what the other blocks already found. Recommendations for a person to act on,
 * never code changes or automatic actions; no AI call.
 */

const MISSING_LABEL: Record<MissingInfoCode, string> = {
  steps: 'steps to reproduce',
  expected: 'expected result',
  actual: 'actual result',
  environment: 'environment (browser, OS or device)',
  evidence: 'a screenshot, video or log',
  reproducibility: 'how often it happens',
}

const RELATION_RANK: Record<ImpactView['testCases'][number]['relation'], number> = {
  linked: 0,
  profile: 1,
  sameScenario: 2,
  sameFeature: 3,
}

type Dim = 'browser' | 'os' | 'device'
const DIMS: Dim[] = ['browser', 'os', 'device']

function bytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

const norm = (s: string) => s.trim().toLowerCase()

function latestOf(
  recs: RecommendationView[],
  kind: RecommendationView['kind'],
): RecommendationView | undefined {
  return recs.find((r) => r.kind === kind && (r.state === 'PROPOSED' || r.state === 'ACCEPTED'))
}

export function buildPlan(parts: PlanParts): InvestigationPlan {
  const { detail, impact, group, requestInfo, bugs } = parts
  const ref = new Map(detail.reports.map((r) => [r.bugId, r.reference]))
  const refsOf = (ids: string[]) => ids.map((i) => ref.get(i) ?? i).join(', ')
  const profiled = detail.reports.filter((r) => r.profile)
  const latest = detail.recommendations.latest.filter(
    (r) => r.state === 'PROPOSED' || r.state === 'ACCEPTED',
  )
  const profileRefs = (ids: string[]): EvidenceRef[] => ids.map((id) => ({ type: 'profile', id }))

  // ── What to investigate ──
  const investigate: InvestigationPlan['investigate'] = []
  const inv = latestOf(latest, 'INVESTIGATION')
  for (const step of (inv?.value as { steps?: string[] } | undefined)?.steps ?? []) {
    investigate.push({ text: step, source: 'ai', evidence: inv!.evidence })
  }
  const bySignature = new Map<string, string[]>()
  const byTopFrame = new Map<string, string[]>()
  for (const r of profiled) {
    const sig = r.profile!.errorSignature
    if (sig) bySignature.set(sig, [...(bySignature.get(sig) ?? []), r.bugId])
    const top = r.profile!.stackFrames[0]
    if (top) byTopFrame.set(top, [...(byTopFrame.get(top) ?? []), r.bugId])
  }
  for (const [sig, ids] of bySignature) {
    investigate.push({
      text: `Error "${sig}" appears in ${ids.length} of ${detail.reports.length} reports (${refsOf(ids)}).`,
      source: 'data',
      evidence: profileRefs(ids),
    })
  }
  for (const [frame, ids] of byTopFrame) {
    investigate.push({
      text: `Top stack frame ${frame} in ${refsOf(ids)}.`,
      source: 'data',
      evidence: profileRefs(ids),
    })
  }
  for (const e of impact.endpoints) {
    investigate.push({
      text: `Endpoint ${e.value} (in ${e.count} reports).`,
      source: 'data',
      evidence: e.sources,
    })
  }
  const byCase = new Map<string, ImpactView['executions']>()
  for (const x of impact.executions)
    byCase.set(x.testCaseId, [...(byCase.get(x.testCaseId) ?? []), x])
  const title = new Map(impact.testCases.map((t) => [t.id, t.title]))
  const where = (x: ImpactView['executions'][number]) =>
    [x.browsers, x.devices].filter(Boolean).join(', ')
  for (const [caseId, runs] of byCase) {
    const pass = runs.filter((x) => x.result === 'PASS')
    const fail = runs.filter((x) => x.result === 'FAIL')
    if (!pass.length || !fail.length) continue
    const say = (xs: typeof runs) =>
      xs.map((x) => (where(x) ? `${x.id} (${where(x)})` : x.id)).join(', ')
    investigate.push({
      text: `Test case "${title.get(caseId) ?? caseId}" passed in ${say(pass)} and failed in ${say(fail)}.`,
      source: 'data',
      evidence: [...pass, ...fail].map((x) => ({ type: 'testReport', id: x.id })),
    })
  }
  // An environment every report shares that no passing execution mentions.
  const passing = impact.executions.filter((x) => x.result === 'PASS')
  if (passing.length && profiled.length > 0 && profiled.length === detail.reports.length) {
    for (const dim of DIMS) {
      const values = new Set(profiled.map((r) => norm(r.profile!.environment[dim] ?? '')))
      if (values.size !== 1 || values.has('')) continue
      const value = profiled[0]!.profile!.environment[dim]!
      if (passing.some((x) => norm(`${x.browsers ?? ''} ${x.devices ?? ''}`).includes(norm(value))))
        continue
      investigate.push({
        text: `Every report is on ${value}; none of the passing executions (${passing.map((x) => x.id).join(', ')}) mentions it.`,
        source: 'data',
        evidence: [
          ...profileRefs(profiled.map((r) => r.bugId)),
          ...passing.map((x) => ({ type: 'testReport' as const, id: x.id })),
        ],
      })
    }
  }

  // ── Supporting evidence (metadata only, no bytes) ──
  const evidence: InvestigationPlan['evidence'] = []
  for (const b of bugs) {
    for (const a of b.attachments) {
      evidence.push({
        ref: { type: 'attachment', id: a.id },
        label: `${a.name} (${a.mime}, ${bytes(a.sizeBytes)}) on ${b.reference}`,
      })
    }
    if (b.videoUrl)
      evidence.push({
        ref: { type: 'bug', id: b.bugId, field: 'videoUrl' },
        label: `Video on ${b.reference}`,
      })
  }
  for (const x of impact.executions.filter((e) => e.linked)) {
    evidence.push({
      ref: { type: 'testReport', id: x.id },
      label: `Execution ${x.id}: ${x.result}${where(x) ? ` on ${where(x)}` : ''}`,
    })
  }
  const quoted = new Set<string>()
  for (const r of latest) {
    for (const e of r.evidence) {
      const key = JSON.stringify([e.type, e.id, e.field, e.quote])
      if (!e.quote || quoted.has(key)) continue
      quoted.add(key)
      evidence.push({ ref: e, label: `"${e.quote}"` })
    }
  }
  for (const m of detail.matches) {
    if (m.state !== 'REJECTED')
      evidence.push({ ref: { type: 'match', id: m.id }, label: m.explanation })
  }

  // ── Missing information ──
  const missing: InvestigationPlan['missing'] = []
  const codes = new Map<MissingInfoCode, string[]>()
  for (const r of profiled)
    for (const c of r.profile!.missingInfo) codes.set(c, [...(codes.get(c) ?? []), r.bugId])
  for (const [code, ids] of codes) {
    const label = MISSING_LABEL[code]
    missing.push({
      text:
        ids.length === profiled.length
          ? `Missing: ${label}.`
          : `Missing in ${refsOf(ids)}: ${label}.`,
      source: 'profile',
      bugIds: ids,
    })
  }
  const mi = latestOf(latest, 'MISSING_INFO')
  for (const item of (mi?.value as { items?: string[] } | undefined)?.items ?? []) {
    missing.push({ text: item, source: 'ai', bugIds: mi!.bugId ? [mi!.bugId] : [] })
  }

  // ── Likely component, ranked: human-accepted, AI-proposed, feature, profile ──
  const components: InvestigationPlan['components'] = []
  const addComponent = (
    name: string | undefined | null,
    source: InvestigationPlan['components'][number]['source'],
    ids: string[],
  ) => {
    if (!name?.trim()) return
    const hit = components.find((c) => norm(c.name) === norm(name))
    if (hit) hit.bugIds = [...new Set([...hit.bugIds, ...ids])]
    else components.push({ name: name.trim(), source, bugIds: [...new Set(ids)] })
  }
  const allIds = detail.reports.map((r) => r.bugId)
  const causes = detail.recommendations.history.filter((r) => r.kind === 'ROOT_CAUSE')
  for (const state of ['ACCEPTED', 'PROPOSED'] as const) {
    for (const r of causes.filter((c) => c.state === state)) {
      addComponent(
        (r.value as { component?: string }).component,
        state === 'ACCEPTED' ? 'human' : 'ai',
        r.bugId ? [r.bugId] : allIds,
      )
    }
  }
  for (const b of bugs) addComponent(b.featureName, 'feature', [b.bugId])
  for (const r of profiled)
    for (const c of r.profile!.components) addComponent(c, 'profile', [r.bugId])

  // ── What to test after the fix ──
  const others = (group?.issueIds ?? []).filter((i) => i !== detail.issue.id)
  const envs = impact.environments.reportedOn
    .map((e) => [e.value.browser, e.value.os, e.value.device].filter(Boolean).join(' / '))
    .filter(Boolean)
  const retest: InvestigationPlan['retest'] = {
    testCaseIds: [...impact.testCases]
      .sort((a, b) => RELATION_RANK[a.relation] - RELATION_RANK[b.relation])
      .map((t) => t.id),
    steps: allIds.map((id) => ({ type: 'bug', id, field: 'stepsToReproduce' })),
    environments: [...new Set([...envs, ...impact.environments.notYetReportedOn])],
    issueIds: others,
  }

  // ── Investigate together ──
  const together: InvestigationPlan['together'] = []
  const seen = new Set<string>()
  const refOf = new Map([
    ...parts.groupRefs.map((g) => [g.id, g.reference] as const),
    ...impact.sharedCause.map((e) => [e.other.id, e.other.reference] as const),
  ])
  for (const e of impact.sharedCause) {
    const reason = e.likelySame
      ? `May be the same issue (consider merging): ${e.detail}`
      : `May share a cause: ${e.detail}`
    const key = `${e.other.id}\n${reason}`
    if (seen.has(key)) continue
    seen.add(key)
    together.push({ issueId: e.other.id, reference: e.other.reference, reason })
  }
  for (const id of others) {
    if (together.some((t) => t.issueId === id && !t.reason.startsWith('May be the same'))) continue
    together.push({
      issueId: id,
      reference: refOf.get(id) ?? id,
      reason: `Same root-cause group: ${group!.reasons.join('; ')}`,
    })
  }

  return { investigate, evidence, missing, requestInfo, components, retest, together }
}
