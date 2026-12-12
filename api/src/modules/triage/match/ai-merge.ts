/**
 * Turns a model's comparison into match proposals (BT4). Pure.
 *
 * The model can only propose: it never produces EXACT_DUPLICATE (only the
 * deterministic matcher can, because only that attaches automatically), it
 * can only raise a pair above what the deterministic signals said, and it can
 * only talk about candidates it was shown. Its text is untrusted and capped.
 */
import {
  kindRank,
  type MatchKind,
  type MatchSignal,
  type MatchSignalName,
  type Verdict,
} from './score.js'

export interface AiCompareItem {
  candidateBugId: string
  kind: MatchKind
  confidence: number
  explanation: string
}

const MAX_TEXT = 400
/** Facts that say where and how a defect was seen, not what failed: two defects on one page share them. */
const PAGE_AND_STEPS = new Set<MatchSignalName>(['url', 'steps', 'component'])
const clip = (s: string, n = MAX_TEXT) => {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n - 3) + '...' : t
}

/**
 * @param offered what the model was shown: the deterministic verdict per
 *   candidate, or an INDEPENDENT placeholder for a report with no shared facts.
 * @returns only the pairs the model raised; everything else stays as it was.
 */
export function mergeAiVerdicts(offered: Verdict[], items: AiCompareItem[]): Verdict[] {
  const byId = new Map(offered.map((v) => [v.candidateBugId, v]))
  const out: Verdict[] = []
  const seen = new Set<string>()
  for (const item of items) {
    const base = byId.get(item.candidateBugId)
    if (!base || seen.has(item.candidateBugId)) continue // not shown to the model, or repeated
    seen.add(item.candidateBugId)
    if (base.kind === 'EXACT_DUPLICATE') continue // already settled by facts
    const kind: MatchKind = item.kind === 'EXACT_DUPLICATE' ? 'LIKELY_DUPLICATE' : item.kind
    if (kindRank(kind) <= kindRank(base.kind)) continue // AI never lowers or repeats a verdict
    const rationale = clip(String(item.explanation ?? ''))
    if (!rationale) continue // a proposal must say why
    const raw = Number.isFinite(item.confidence) ? Math.round(item.confidence) : 0
    const confidence = Math.max(0, Math.min(kind === 'LIKELY_DUPLICATE' ? 89 : 60, raw))
    const signals: MatchSignal[] = [...base.signals, { signal: 'semantic', detail: rationale }]
    const facts = base.signals.length
      ? ` Shared facts: ${base.signals.map((s) => s.signal).join(', ')}.`
      : ''
    out.push({
      candidateBugId: item.candidateBugId,
      kind,
      method: 'AI',
      confidence,
      signals,
      explanation: `${rationale}${facts}`,
    })
  }
  return out
}

/**
 * mergeAiVerdicts over rule verdicts. A rule "likely" is offered as "related", so the AI agreeing still gives an AI row
 * instead of being dropped as no higher. That row keeps the AI's own confidence: an automatic merge
 * (AUTO_MERGE_CONFIDENCE) must rest on how sure the AI is, never on the rule's score.
 */
export function mergeAiOverRules(shown: Verdict[], items: AiCompareItem[]): Verdict[] {
  const asked = shown.map((v) =>
    v.kind === 'LIKELY_DUPLICATE' ? { ...v, kind: 'RELATED' as const } : v,
  )
  const raised = mergeAiVerdicts(asked, items)
  // A rule "likely" from only the same page and steps is lowered to related when the AI says it is a different defect.
  const lowered = shown.flatMap((v): Verdict[] => {
    if (v.kind !== 'LIKELY_DUPLICATE' || !v.signals.every((s) => PAGE_AND_STEPS.has(s.signal)))
      return []
    const item = items.find((i) => i.candidateBugId === v.candidateBugId)
    if (!item || (item.kind !== 'RELATED' && item.kind !== 'INDEPENDENT')) return []
    const rationale = clip(String(item.explanation ?? ''))
    if (!rationale) return []
    return [
      {
        candidateBugId: v.candidateBugId,
        kind: 'RELATED',
        method: 'AI',
        confidence: Math.min(60, v.confidence),
        signals: [...v.signals, { signal: 'semantic', detail: rationale }],
        explanation: `${rationale} Shared facts: ${v.signals.map((s) => s.signal).join(', ')}.`,
      },
    ]
  })
  return [...raised, ...lowered]
}
