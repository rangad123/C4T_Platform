import { describe, expect, it } from 'vitest'
import { mergeAiOverRules, mergeAiVerdicts } from '../../src/modules/triage/match/ai-merge.js'
import { AUTO_MERGE_CONFIDENCE } from '../../src/modules/triage/match/match.service.js'
import type { Verdict } from '../../src/modules/triage/match/score.js'

const placeholder = (id: string): Verdict => ({
  candidateBugId: id,
  kind: 'INDEPENDENT',
  method: 'SYSTEM',
  confidence: 0,
  signals: [],
  explanation: '',
})
const related: Verdict = {
  candidateBugId: 'rel',
  kind: 'RELATED',
  method: 'SYSTEM',
  confidence: 45,
  signals: [{ signal: 'url', detail: 'https://shop.test/checkout' }],
  explanation: 'Related: both reports show the same page.',
}
const exact: Verdict = { ...related, candidateBugId: 'ex', kind: 'EXACT_DUPLICATE', confidence: 97 }

describe('mergeAiVerdicts', () => {
  it('different wording, same defect: the model proposes a likely duplicate, never exact', () => {
    const [v, ...rest] = mergeAiVerdicts(
      [placeholder('b')],
      [
        {
          candidateBugId: 'b',
          kind: 'EXACT_DUPLICATE',
          confidence: 99,
          explanation: 'Both describe the pay button doing nothing after entering a card.',
        },
      ],
    )
    expect(rest).toHaveLength(0)
    expect(v!.kind).toBe('LIKELY_DUPLICATE')
    expect(v!.method).toBe('AI')
    expect(v!.confidence).toBeLessThan(90)
    expect(v!.signals).toEqual([
      { signal: 'semantic', detail: expect.stringContaining('pay button') },
    ])
    // The explanation is the model's reason, read by people: no tag, no instruction.
    expect(v!.explanation).toContain('pay button')
    expect(v!.explanation).not.toMatch(/AI suggestion|person should confirm/)
  })

  it('raises a related pair and keeps its deterministic signals', () => {
    const [v] = mergeAiVerdicts(
      [related],
      [
        {
          candidateBugId: 'rel',
          kind: 'LIKELY_DUPLICATE',
          confidence: 80,
          explanation: 'Same symptom, same step.',
        },
      ],
    )
    expect(v!.kind).toBe('LIKELY_DUPLICATE')
    expect(v!.signals.map((s) => s.signal)).toEqual(['url', 'semantic'])
  })

  it('never lowers, repeats or overrides a verdict, and drops unshown or unexplained candidates', () => {
    expect(
      mergeAiVerdicts(
        [related, exact, placeholder('p')],
        [
          { candidateBugId: 'rel', kind: 'INDEPENDENT', confidence: 90, explanation: 'unrelated' },
          { candidateBugId: 'rel', kind: 'RELATED', confidence: 90, explanation: 'related' },
          { candidateBugId: 'ex', kind: 'LIKELY_DUPLICATE', confidence: 90, explanation: 'x' },
          {
            candidateBugId: 'other-project-bug',
            kind: 'LIKELY_DUPLICATE',
            confidence: 90,
            explanation: 'x',
          },
          { candidateBugId: 'p', kind: 'LIKELY_DUPLICATE', confidence: 90, explanation: '   ' },
        ],
      ),
    ).toEqual([])
  })

  it('a model verdict equal to or below the deterministic one is not a proposal', () => {
    const likely: Verdict = {
      ...related,
      candidateBugId: 'lk',
      kind: 'LIKELY_DUPLICATE',
      confidence: 75,
    }
    expect(
      mergeAiVerdicts(
        [related, likely],
        [
          { candidateBugId: 'rel', kind: 'RELATED', confidence: 55, explanation: 'same page' },
          { candidateBugId: 'lk', kind: 'RELATED', confidence: 55, explanation: 'only related' },
        ],
      ),
    ).toEqual([])
  })

  it('clamps confidence and caps the model text', () => {
    const [v] = mergeAiVerdicts(
      [placeholder('b')],
      [{ candidateBugId: 'b', kind: 'RELATED', confidence: 250, explanation: 'x'.repeat(5000) }],
    )
    expect(v!.confidence).toBe(60)
    expect(v!.signals[0]!.detail.length).toBeLessThanOrEqual(400)
  })
})

describe("mergeAiOverRules: an automatic merge rests on the AI's own confidence (owner: 85 or above)", () => {
  // mergeConfidentDuplicates merges PROPOSED rows with these fields; anything else stays a proposal for a person.
  const autoMerges = (v: Verdict) =>
    v.method === 'AI' &&
    (v.kind === 'LIKELY_DUPLICATE' || v.kind === 'EXACT_DUPLICATE') &&
    v.confidence >= AUTO_MERGE_CONFIDENCE
  const ruleLikely = (confidence: number): Verdict => ({
    ...related,
    candidateBugId: 'lk',
    kind: 'LIKELY_DUPLICATE',
    confidence,
  })
  const aiSays = (confidence: number, candidateBugId = 'lk') => [
    {
      candidateBugId,
      kind: 'LIKELY_DUPLICATE' as const,
      confidence,
      explanation: 'Both crash in pay().',
    },
  ]

  it('the gate is 85', () => expect(AUTO_MERGE_CONFIDENCE).toBe(85))

  it('AI at 84 on a rule "likely": no automatic merge, still a likely-duplicate proposal', () => {
    const [v, ...rest] = mergeAiOverRules([ruleLikely(90)], aiSays(84))
    expect(rest).toHaveLength(0)
    expect(v).toMatchObject({ kind: 'LIKELY_DUPLICATE', method: 'AI', confidence: 84 })
    expect(autoMerges(v!)).toBe(false)
  })

  it('AI at 85 on a rule "likely": merges automatically', () => {
    const [v] = mergeAiOverRules([ruleLikely(80)], aiSays(85))
    expect(v).toMatchObject({ kind: 'LIKELY_DUPLICATE', method: 'AI', confidence: 85 })
    expect(autoMerges(v!)).toBe(true)
  })

  it('AI at 30 on a rule "likely" at 92: no automatic merge', () => {
    const [v] = mergeAiOverRules([ruleLikely(92)], aiSays(30))
    expect(v).toMatchObject({ kind: 'LIKELY_DUPLICATE', method: 'AI', confidence: 30 })
    expect(autoMerges(v!)).toBe(false)
  })

  it('a rule "likely" from only the same page and steps is lowered to related when the AI says it is a different defect', () => {
    const pageAndSteps: Verdict = {
      ...ruleLikely(82),
      signals: [
        { signal: 'url', detail: 'https://shop.example.com/checkout' },
        { signal: 'steps', detail: 'open look at the order summary' },
      ],
    }
    const withStack: Verdict = {
      ...pageAndSteps,
      candidateBugId: 'st',
      signals: [...pageAndSteps.signals, { signal: 'stack', detail: 'Cart.sum' }],
    }
    const out = mergeAiOverRules(
      [pageAndSteps, withStack],
      [
        {
          candidateBugId: 'lk',
          kind: 'INDEPENDENT',
          confidence: 95,
          explanation: 'One is the Pay button, the other the tax rate.',
        },
        { candidateBugId: 'st', kind: 'INDEPENDENT', confidence: 95, explanation: 'Different.' },
      ],
    )
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ candidateBugId: 'lk', kind: 'RELATED', method: 'AI' })
    expect(out[0]!.confidence).toBeLessThanOrEqual(60)
  })

  it('a rule-only exact match is untouched: no AI row, and the rule row is never an AI auto-merge', () => {
    expect(mergeAiOverRules([exact], aiSays(99, 'ex'))).toEqual([])
    expect(autoMerges(exact)).toBe(false) // placeReport attaches it, as before
  })
})
