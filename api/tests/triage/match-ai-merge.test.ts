import { describe, expect, it } from 'vitest'
import { mergeAiVerdicts } from '../../src/modules/triage/match/ai-merge.js'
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
