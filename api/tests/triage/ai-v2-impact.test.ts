import { describe, expect, it } from 'vitest'
import { verifiedEvidence, verifiedItems } from '../../src/modules/triage/ai/evidence.js'
import { PROMPT_VERSIONS } from '../../src/modules/triage/ai/index.js'
import {
  analysisInputSchema,
  analysisOutputSchema,
  recommendationValueSchemas,
  type AnalysisInput,
  type AnalysisOutput,
} from '../../src/modules/triage/triage.types.js'

/**
 * AI v2 (PHASE_2_DESIGN.md §1, acceptance 2): IMPACT roles and flags stay only with a verbatim quote (a role
 * only when its words are in that quote), one bad item never costs the rest, refs to history and test cases
 * must name rows that were sent, and v1 rows and inputs still parse.
 */

const input: AnalysisInput = {
  projectId: 'p1',
  issueId: 'i1',
  reports: [
    {
      bugId: 'b1',
      reference: 'BUG-1',
      createdAt: new Date('2026-11-01'),
      severity: 'MEDIUM',
      status: 'NEW',
      title: 'Draft lost',
      description: 'Admin users lose the saved draft after the session times out.',
      preCondition: null,
      stepsToReproduce: '1. Write a draft 2. Wait 30 minutes',
      expectedResult: null,
      actualResult: 'The draft is gone. Copying the text first works around it.',
      featureName: null,
      profile: null,
    },
  ],
  attachments: [],
  comments: [],
  testReports: [],
  matches: [],
  history: {
    issues: [
      {
        id: 'i0',
        reference: 'TRI-0',
        title: 'Draft vanished',
        status: 'VERIFIED',
        rootCause: 'Session store evicts drafts',
        component: 'session',
        severity: null,
        priority: null,
      },
    ],
    decisions: [
      {
        id: 'd0',
        issueId: 'i0',
        action: 'NOT_A_BUG',
        note: 'Works as designed for guests',
        toValue: null,
        createdAt: new Date('2026-10-01'),
      },
    ],
  },
  testCases: [{ id: 'tc1', title: 'Save a draft', feature: 'Editor' }],
}

const ref = (quote: string) => ({ type: 'bug' as const, id: 'b1', quote })
const impact = (value: NonNullable<AnalysisOutput['IMPACT']>['value']): AnalysisOutput => ({
  IMPACT: {
    value,
    rationale: 'From the report.',
    evidence: [ref('lose the saved draft')],
    confidence: 70,
  },
})

describe('IMPACT v2 roles and flags', () => {
  it('keeps only the role whose quote is in the input and contains the role; drops a bad flag, keeps the rest', () => {
    const [item] = verifiedItems(
      input,
      impact({
        text: 'Admins lose drafts.',
        areas: ['Editor'],
        roles: [
          { role: 'Admin', evidence: ref('admin users lose the saved draft') },
          { role: 'manager', evidence: ref('Managers lose the saved draft') },
          { role: 'guest', evidence: ref('lose the saved draft') },
        ],
        flags: [
          { flag: 'DATA_LOSS', evidence: ref('The draft is gone.') },
          {
            flag: 'WORKAROUND',
            evidence: { ...ref('Copying the text first works around it'), field: 'actualResult' },
          },
          { flag: 'SECURITY', evidence: ref('the session token leaks') },
          {
            flag: 'BLOCKS_WORKFLOW',
            evidence: { type: 'bug', id: 'other-bug', quote: 'The draft is gone.' },
          },
        ],
      }),
    )
    expect(item!.kind).toBe('IMPACT')
    const v = item!.value as NonNullable<AnalysisOutput['IMPACT']>['value']
    expect(v.text).toBe('Admins lose drafts.')
    expect(v.areas).toEqual(['Editor'])
    expect(v.roles!.map((r) => r.role)).toEqual(['Admin'])
    expect(v.flags!.map((f) => f.flag)).toEqual(['DATA_LOSS', 'WORKAROUND'])
  })

  it('a role or flag without a quote does not parse; a v1 IMPACT (no roles, no flags) still does and is kept as is', () => {
    expect(
      recommendationValueSchemas.IMPACT.safeParse({
        text: 't',
        areas: [],
        roles: [{ role: 'admin', evidence: { type: 'bug', id: 'b1' } }],
      }).success,
    ).toBe(false)
    const v1 = { text: 'Checkout is affected.', areas: ['Checkout'] }
    expect(recommendationValueSchemas.IMPACT.parse(v1)).toEqual(v1)
    const out = analysisOutputSchema.parse(impact(v1))
    expect(verifiedItems(input, out)[0]!.value).toEqual(v1)
  })

  it('a v1 input (no history, no testCases) still parses', () => {
    const { history: _h, testCases: _t, ...v1 } = input
    expect(analysisInputSchema.safeParse(v1).success).toBe(true)
  })
})

describe('refs to history and test cases', () => {
  it('are kept when they name a row that was sent and quote it, dropped otherwise', () => {
    const kept = verifiedEvidence(input, [
      { type: 'issue', id: 'i0', field: 'rootCause', quote: 'evicts drafts' },
      { type: 'decision', id: 'd0', quote: 'Works as designed' },
      { type: 'testCase', id: 'tc1', field: 'title', quote: 'Save a draft' },
      { type: 'issue', id: 'i-unknown' },
      { type: 'decision', id: 'd0', quote: 'invented reason' },
      { type: 'testCase', id: 'tc-other' },
      // An id that exists, but as another kind of row.
      { type: 'testCase', id: 'i0' },
    ])
    expect(kept.map((r) => `${r.type}:${r.id}`)).toEqual([
      'issue:i0',
      'decision:d0',
      'testCase:tc1',
    ])
  })
})

it('analyse asks for prompt v2', () => {
  expect(PROMPT_VERSIONS.analyse).toBe('triage-analyse/2')
})
