import { BugSeverity, TriagePriority } from '@prisma/client'
import type { BugReproducibility, BugType } from '@prisma/client'
import type {
  EvidenceRef,
  ImpactFlag,
  PriorityAssessment,
  PriorityFactor,
  PriorityFacts,
} from '../triage.types.js'

/**
 * The prioritisation model (PHASE_2_DESIGN.md §3). This file is the single place the weights are set;
 * there is no setting. Pure: the same facts always give the same assessment.
 */

// ─── Weights ─────────────────────────────────────────────────────────────────

export const SEVERITY_BASE: Record<BugSeverity, number> = {
  CRITICAL: 60,
  HIGH: 40,
  MEDIUM: 20,
  LOW: 5,
}
export const BLOCKAGE_POINTS = 15
export const REPRO_POINTS: Record<BugReproducibility, number> = {
  ALWAYS: 10,
  SOMETIMES: 5,
  ONCE: 0,
  UNABLE_TO_REPRODUCE: -10,
}
export const REACH_TWO_REPORTERS = 5
export const REACH_THREE_REPORTERS = 10
export const REACH_ENVIRONMENTS_MIN = 3
export const REACH_ENVIRONMENTS_POINTS = 5
export const FREQUENT_REPORTS_MIN = 5
export const FREQUENT_REPORTS_POINTS = 5
export const HISTORY_RETURN_POINTS = 10
export const WORKAROUND_POINTS = -10

/** Bands: P0 at 75 or more, P1 at 50, P2 at 25, else P3. */
export const BANDS: { min: number; priority: TriagePriority }[] = [
  { min: 75, priority: TriagePriority.P0 },
  { min: 50, priority: TriagePriority.P1 },
  { min: 25, priority: TriagePriority.P2 },
]

/** The AI's severity, priority and category count only at this confidence or above. */
export const AI_MIN_CONFIDENCE = 50
/** An AI impact flag, or an AI security label, makes an issue Critical only at this confidence or above (owner). */
export const AI_CRITICAL_CONFIDENCE = 80

export const CONFIDENCE_START = 50
export const CONFIDENCE_REPRO = 15
export const CONFIDENCE_EVIDENCE = 10
export const CONFIDENCE_EXECUTION = 10
export const CONFIDENCE_REPORTERS = 10
export const CONFIDENCE_MISSING_EACH = -10
export const CONFIDENCE_UNABLE = -20

// ─── Facts ───────────────────────────────────────────────────────────────────

export type AiState = 'PROPOSED' | 'ACCEPTED'
export type MemberFacts = PriorityFacts['members'][number]
export type { PriorityFacts, ImpactFlag }

/**
 * P2B history signals (`historySignals`, which also counts pre-triage BugStatusHistory) add to the facts and
 * never take away: the recurrence count becomes the largest of what the facts already hold, the recurrences
 * and the returns after a fix. "Returned after fix or recurrence at least once" is then `recurrenceCount > 0`.
 */
export function withHistory(
  f: PriorityFacts,
  h: { recurrenceCount: number; returnedAfterFixCount: number } | undefined,
): PriorityFacts {
  if (!h) return f
  return {
    ...f,
    recurrenceCount: Math.max(f.recurrenceCount, h.recurrenceCount, h.returnedAfterFixCount),
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

const SEVERITY_RANK: Record<BugSeverity, number> = { CRITICAL: 3, HIGH: 2, MEDIUM: 1, LOW: 0 }
const PRIORITY_RANK: Record<TriagePriority, number> = { P0: 0, P1: 1, P2: 2, P3: 3 }
const REPRO_RANK: Record<string, number> = {
  ALWAYS: 3,
  SOMETIMES: 2,
  ONCE: 1,
  UNABLE_TO_REPRODUCE: 0,
}
const SEVERITY_LABEL: Record<BugSeverity, string> = {
  CRITICAL: 'Critical',
  HIGH: 'High',
  MEDIUM: 'Medium',
  LOW: 'Low',
}

export function higherSeverity(a: BugSeverity, b: BugSeverity): BugSeverity {
  return SEVERITY_RANK[b] > SEVERITY_RANK[a] ? b : a
}
/** P0 is the highest. */
export function higherPriority(a: TriagePriority, b: TriagePriority): TriagePriority {
  return PRIORITY_RANK[b] < PRIORITY_RANK[a] ? b : a
}
export function priorityRank(p: TriagePriority): number {
  return PRIORITY_RANK[p]
}

export function bandOf(score: number): TriagePriority {
  for (const b of BANDS) if (score >= b.min) return b.priority
  return TriagePriority.P3
}

const bugRef = (bugId: string, field?: string): EvidenceRef =>
  field ? { type: 'bug', id: bugId, field } : { type: 'bug', id: bugId }
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/** The best reproducibility any member reports: one person reproducing it is enough. */
function issueReproducibility(f: PriorityFacts): BugReproducibility | null {
  let best: BugReproducibility | null = null
  for (const m of f.members) {
    if (!(m.reproducibility in REPRO_RANK)) continue
    if (best === null || REPRO_RANK[m.reproducibility]! > REPRO_RANK[best]!)
      best = m.reproducibility as BugReproducibility
  }
  return best
}

function flagOf(f: PriorityFacts, flag: ImpactFlag) {
  return f.aiFlags.find((x) => x.flag === flag) ?? null
}

function distinctEnvironments(f: PriorityFacts): number {
  const keys = new Set<string>()
  for (const m of f.members) {
    const { browser, os, device } = m.environment
    if (!browser && !os && !device) continue
    keys.add([browser, os, device].map((v) => (v ?? '').trim().toLowerCase()).join('|'))
  }
  return keys.size
}

// ─── Severity ────────────────────────────────────────────────────────────────

interface SeverityResult {
  /** From the rules alone. */
  rule: BugSeverity
  /** After the AI view: the AI's severity when it is confident, never below Critical for security or data loss. */
  severity: BugSeverity
  reasons: string[]
  ruleEvidence: EvidenceRef[]
  blocks: boolean
  security: boolean
  dataLoss: boolean
}

function severityOf(f: PriorityFacts): SeverityResult {
  const reasons: string[] = []
  // A report filed without a type reads as the AI's confident classification.
  const aiType = confidentAiCategory(f)
  const typeOf = (m: MemberFacts) => m.type ?? aiType
  // A person's acceptance counts at any confidence, as accepting the category does in AI Studio.
  const aiSecurity =
    aiType === 'SECURITY' &&
    (f.aiCategory!.state === 'ACCEPTED' || f.aiCategory!.confidence >= AI_CRITICAL_CONFIDENCE)
  const securityBugs = f.members.filter((m) => m.type === 'SECURITY' || (!m.type && aiSecurity))
  const securityFlag = flagOf(f, 'SECURITY')
  const dataLossFlag = flagOf(f, 'DATA_LOSS')
  const blockFlag = flagOf(f, 'BLOCKS_WORKFLOW')
  const blockedRuns = f.executions.blocked
  const crashBugs = f.members.filter((m) => typeOf(m) === 'CRASH' || typeOf(m) === 'APP_FREEZE')
  const security = securityBugs.length > 0 || securityFlag !== null
  const dataLoss = dataLossFlag !== null
  const blocks = blockFlag !== null || blockedRuns > 0

  // The severity most reporters gave (a tie takes the higher); Medium when no report states one.
  const counts = new Map<BugSeverity, number>()
  for (const m of f.members) counts.set(m.severity, (counts.get(m.severity) ?? 0) + 1)
  let reported: BugSeverity = BugSeverity.MEDIUM
  let bestCount = -1
  for (const [sev, n] of counts) {
    if (n > bestCount || (n === bestCount && SEVERITY_RANK[sev] > SEVERITY_RANK[reported])) {
      reported = sev
      bestCount = n
    }
  }

  let rule: BugSeverity
  let ruleEvidence: EvidenceRef[] = []
  if (security || dataLoss || (crashBugs.length > 0 && blocks)) {
    rule = BugSeverity.CRITICAL
    if (securityBugs.length) {
      reasons.push(`Critical: ${plural(securityBugs.length, 'report')} filed as a security defect.`)
      ruleEvidence = securityBugs.map((m) => bugRef(m.bugId, 'type'))
    } else if (securityFlag) {
      reasons.push(`Critical: a security risk is quoted from the report.`)
      ruleEvidence = securityFlag.evidence
    } else if (dataLossFlag) {
      reasons.push(`Critical: data loss is quoted from the report.`)
      ruleEvidence = dataLossFlag.evidence
    } else {
      reasons.push('Critical: the app crashes or freezes and this blocks the workflow.')
      ruleEvidence = crashBugs.map((m) => bugRef(m.bugId, 'type'))
    }
  } else if ((blocks || crashBugs.length > 0) && reported !== BugSeverity.CRITICAL) {
    // Raises to High; reports rated Critical keep that severity below.
    rule = BugSeverity.HIGH
    if (blockFlag) {
      reasons.push(`High: the report says it blocks the workflow.`)
      ruleEvidence = blockFlag.evidence
    } else if (blockedRuns) {
      reasons.push(`High: ${plural(blockedRuns, 'linked test execution')} ended BLOCKED.`)
      ruleEvidence = f.executions.refs
    } else {
      reasons.push(`High: ${plural(crashBugs.length, 'report')} filed as a crash or freeze.`)
      ruleEvidence = crashBugs.map((m) => bugRef(m.bugId, 'type'))
    }
  } else if (
    f.members.length > 0 &&
    f.members.every((m) => typeOf(m) === 'UI' || typeOf(m) === 'UX') &&
    !f.members.some((m) => m.severity === 'HIGH' || m.severity === 'CRITICAL')
  ) {
    rule = BugSeverity.LOW
    reasons.push(
      'Low: every report is a UI or UX defect and no reporter rated it High or Critical.',
    )
    ruleEvidence = f.members.map((m) => bugRef(m.bugId, 'type'))
  } else {
    rule = reported
    if (f.members.length === 0) reasons.push('Medium: no live report states a severity.')
    else
      reasons.push(
        `${SEVERITY_LABEL[rule]}: the severity most reporters gave (${bestCount} of ${f.members.length}).`,
      )
    ruleEvidence = f.members
      .filter((m) => m.severity === rule)
      .map((m) => bugRef(m.bugId, 'severity'))
  }

  let severity = rule
  const ai = f.aiSeverity
  if (ai && ai.confidence >= AI_MIN_CONFIDENCE && ai.severity !== rule) {
    const lowers = SEVERITY_RANK[ai.severity] < SEVERITY_RANK[rule]
    if (!(lowers && (security || dataLoss))) {
      severity = ai.severity
      reasons.push(
        `${lowers ? 'Lowered' : 'Raised'} to ${SEVERITY_LABEL[severity]} by the AI (${ai.confidence}%).`,
      )
    }
  }
  return { rule, severity, reasons, ruleEvidence, blocks, security, dataLoss }
}

// ─── Assessment ──────────────────────────────────────────────────────────────

/**
 * Severity, priority and confidence for one issue, each with its reasons. The factor points add up
 * exactly to `score`. Human values win in `effective`; the engine never replaces them.
 */
export function assessPriority(f: PriorityFacts): PriorityAssessment {
  const sev = severityOf(f)
  const factors: PriorityFactor[] = []
  const add = (x: PriorityFactor) => factors.push(x)

  add({
    code: 'SEVERITY_BASE',
    sentence: `Severity ${SEVERITY_LABEL[sev.rule]} from the reports: ${SEVERITY_BASE[sev.rule]} points.`,
    points: SEVERITY_BASE[sev.rule],
    source: 'report',
    evidence: sev.ruleEvidence,
  })

  // The model's own SEVERITY row: one line; it carries points only when it moved severity.
  if (f.aiSeverity) {
    const moved = sev.severity !== sev.rule
    const points = moved ? SEVERITY_BASE[sev.severity] - SEVERITY_BASE[sev.rule] : 0
    const effect = moved
      ? `severity becomes ${SEVERITY_LABEL[sev.severity]}`
      : f.aiSeverity.confidence < AI_MIN_CONFIDENCE
        ? `below ${AI_MIN_CONFIDENCE}% confidence, so it changes nothing`
        : 'it agrees with the reports, or security or data loss keeps it Critical'
    add({
      code: 'AI_VIEW',
      sentence: `The AI's view: ${SEVERITY_LABEL[f.aiSeverity.severity]}, ${f.aiSeverity.confidence}%; ${effect}.`,
      points,
      source: 'ai',
      aiState: f.aiSeverity.state,
      evidence: [{ type: 'issue', id: f.issueId, field: 'recommendations' }],
    })
  }

  if (sev.blocks) {
    const flag = flagOf(f, 'BLOCKS_WORKFLOW')
    if (flag) {
      add({
        code: 'WORKFLOW_BLOCKED',
        sentence: `Blocks the workflow.`,
        points: BLOCKAGE_POINTS,
        source: 'ai',
        aiState: flag.state,
        evidence: flag.evidence,
      })
    } else {
      add({
        code: 'WORKFLOW_BLOCKED',
        sentence: `Blocks the workflow: ${plural(f.executions.blocked, 'linked test execution')} ended BLOCKED.`,
        points: BLOCKAGE_POINTS,
        source: 'execution',
        evidence: f.executions.refs,
      })
    }
  }

  const repro = issueReproducibility(f)
  if (repro) {
    const who = f.members.filter((m) => m.reproducibility === repro)
    const best = who.find((m) => m.occurrence != null && m.outOf != null)
    const label = repro.replaceAll('_', ' ').toLowerCase()
    add({
      code: 'REPRODUCIBILITY',
      sentence: `Reproducibility ${label}${best ? ` (${best.occurrence} of ${best.outOf} attempts)` : ''}.`,
      points: REPRO_POINTS[repro],
      source: 'report',
      evidence: who.map((m) => bugRef(m.bugId, 'reproducibility')),
    })
  }

  const reporters = new Set(f.members.map((m) => m.reportedById)).size
  if (reporters >= 2) {
    add({
      code: 'REACH_REPORTERS',
      sentence: `Reported by ${reporters} different people.`,
      points: reporters >= 3 ? REACH_THREE_REPORTERS : REACH_TWO_REPORTERS,
      source: 'report',
      evidence: f.members.map((m) => bugRef(m.bugId)),
    })
  }
  const envs = distinctEnvironments(f)
  if (envs >= REACH_ENVIRONMENTS_MIN) {
    add({
      code: 'REACH_ENVIRONMENTS',
      sentence: `Seen on ${envs} different browser, OS or device combinations.`,
      points: REACH_ENVIRONMENTS_POINTS,
      source: 'report',
      evidence: f.members.map((m) => bugRef(m.bugId, 'environment')),
    })
  }

  if (f.members.length >= FREQUENT_REPORTS_MIN) {
    add({
      code: 'FREQUENCY_REPORTS',
      sentence: `${f.members.length} reports of this issue.`,
      points: FREQUENT_REPORTS_POINTS,
      source: 'report',
      evidence: f.members.map((m) => bugRef(m.bugId)),
    })
  }
  if (f.recurrenceCount > 0) {
    add({
      code: 'HISTORY_RETURNED',
      sentence: `History: came back (reopened or returned after a fix) ${plural(f.recurrenceCount, 'time')}.`,
      points: HISTORY_RETURN_POINTS,
      source: 'history',
      evidence: [{ type: 'issue', id: f.issueId }],
    })
  }

  const workaround = flagOf(f, 'WORKAROUND')
  if (workaround && sev.severity !== BugSeverity.CRITICAL) {
    add({
      code: 'WORKAROUND',
      sentence: `A workaround is quoted from the report.`,
      points: WORKAROUND_POINTS,
      source: 'ai',
      aiState: workaround.state,
      evidence: workaround.evidence,
    })
  }

  const score = factors.reduce((s, x) => s + x.points, 0)
  let priority = bandOf(score)
  const aiP = f.aiPriority
  if (aiP && aiP.confidence >= AI_MIN_CONFIDENCE && aiP.priority !== priority) {
    add({
      code: 'AI_PRIORITY',
      sentence: `The AI's view: ${aiP.priority}, ${aiP.confidence}%; priority becomes ${aiP.priority} (0 points).`,
      points: 0,
      source: 'ai',
      aiState: aiP.state,
      evidence: [{ type: 'issue', id: f.issueId, field: 'recommendations' }],
    })
    priority = aiP.priority
  }
  if ((sev.security || sev.dataLoss) && priorityRank(priority) > priorityRank(TriagePriority.P1)) {
    priority = TriagePriority.P1
    add({
      code: 'FLOOR_SECURITY_DATA_LOSS',
      sentence: 'Security or data loss: priority is at least P1 whatever the points (0 points).',
      points: 0,
      source: sev.security && f.members.some((m) => m.type === 'SECURITY') ? 'report' : 'ai',
      evidence: [],
    })
  }
  if (
    sev.severity === BugSeverity.CRITICAL &&
    repro === 'ALWAYS' &&
    sev.blocks &&
    priority !== TriagePriority.P0
  ) {
    priority = TriagePriority.P0
    add({
      code: 'FLOOR_CRITICAL_ALWAYS_BLOCKING',
      sentence:
        'Critical, always reproducible and blocking: priority is P0 whatever the points (0 points).',
      points: 0,
      source: 'report',
      evidence: [],
    })
  }

  const confidence = confidenceOf(f, repro)
  const humanUsed = f.human.severity !== null || f.human.priority !== null
  return {
    recommended: { severity: sev.severity, priority, score },
    confidence,
    factors,
    severityReasons: sev.reasons,
    category: categoryOf(f),
    effective: {
      severity: f.human.severity ?? sev.severity,
      priority: f.human.priority ?? priority,
      source: humanUsed ? 'human' : 'engine',
    },
  }
}

function confidentAiCategory(f: PriorityFacts): BugType | null {
  const ai = f.aiCategory
  return ai && ai.confidence >= AI_MIN_CONFIDENCE && ai.category !== 'OTHER' ? ai.category : null
}

/** The AI's classification when it is confident, else the type most reporters gave. */
function categoryOf(f: PriorityFacts): BugType | null {
  const ai = confidentAiCategory(f)
  if (ai) return ai
  const counts = new Map<BugType, number>()
  for (const m of f.members) if (m.type) counts.set(m.type, (counts.get(m.type) ?? 0) + 1)
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null
}

function confidenceOf(
  f: PriorityFacts,
  repro: BugReproducibility | null,
): PriorityAssessment['confidence'] {
  const reasons: string[] = []
  let v = CONFIDENCE_START
  reasons.push(`Starts at ${CONFIDENCE_START}.`)
  if (
    f.members.some(
      (m) =>
        (m.reproducibility === 'ALWAYS' || m.reproducibility === 'SOMETIMES') &&
        m.occurrence != null,
    )
  ) {
    v += CONFIDENCE_REPRO
    reasons.push(`+${CONFIDENCE_REPRO}: reproduced, with how often it happened recorded.`)
  }
  if (f.members.some((m) => m.hasAttachment || m.hasVideo)) {
    v += CONFIDENCE_EVIDENCE
    reasons.push(`+${CONFIDENCE_EVIDENCE}: an attachment or video is attached.`)
  }
  if (f.executions.fail + f.executions.blocked > 0) {
    v += CONFIDENCE_EXECUTION
    reasons.push(`+${CONFIDENCE_EXECUTION}: a linked test execution failed or was blocked.`)
  }
  if (new Set(f.members.map((m) => m.reportedById)).size >= 2) {
    v += CONFIDENCE_REPORTERS
    reasons.push(`+${CONFIDENCE_REPORTERS}: two or more independent reporters.`)
  }
  const missing = new Set(f.members.flatMap((m) => m.missingInfo))
  for (const code of ['steps', 'actual', 'expected'] as const) {
    if (!missing.has(code)) continue
    v += CONFIDENCE_MISSING_EACH
    reasons.push(
      `${CONFIDENCE_MISSING_EACH}: ${code === 'steps' ? 'steps to reproduce' : `${code} result`} missing.`,
    )
  }
  if (repro === 'UNABLE_TO_REPRODUCE') {
    v += CONFIDENCE_UNABLE
    reasons.push(`${CONFIDENCE_UNABLE}: nobody could reproduce it.`)
  }
  if (f.aiConfidences.length) {
    const mean = f.aiConfidences.reduce((s, x) => s + x, 0) / f.aiConfidences.length
    v = Math.round((v + mean) / 2)
    reasons.push(`Averaged with the AI recommendations' mean confidence (${Math.round(mean)}).`)
  }
  v = Math.max(0, Math.min(100, v))
  return { value: v, reasons, confirmed: f.human.confirmed }
}
