import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { verifiedEvidence } from '../../src/modules/triage/ai/evidence.js'
import {
  extractEndpoints,
  extractErrorSignature,
  extractUrls,
} from '../../src/modules/triage/ingest/extract.js'
import { scoreDeterministic, stepsFingerprint } from '../../src/modules/triage/match/score.js'
import type { MatchFacts } from '../../src/modules/triage/match/score.js'
import { assessPriority, type PriorityFacts } from '../../src/modules/triage/priority/model.js'
import type { AnalysisInput, EvidenceRef } from '../../src/modules/triage/triage.types.js'

/**
 * The triage rules golden cases, shared with AI Studio (its tests/platform/triage/triage-golden-unit.test.ts runs the
 * same file): both systems' copies of extraction, duplicate scoring, the evidence check and priority
 * must give these same answers. The file lives in AI_Studio/, read here from the repository root.
 */
interface Side {
  text: string
  steps?: string
  components?: string[]
}
interface Golden {
  signatures: { text: string; expected: string | null }[]
  matches: { name: string; a: Side; b: Side; kind: string | null; confidence?: number }[]
  evidence: {
    report: Record<string, string>
    cases: { name: string; ref: EvidenceRef; kept: boolean }[]
  }
  priority: {
    name: string
    facts: {
      severity: string
      category: string | null
      flags?: string[]
      recurrenceCount?: number
      aiSeverity?: { severity: string; confidence: number }
      aiPriority?: { priority: string; confidence: number }
      aiCategory?: { category: string; confidence: number }
    }
    expected: { severity: string; priority: string; score: number; category: string | null }
  }[]
}
const golden = JSON.parse(
  readFileSync(
    new URL('../../../AI_Studio/tests/fixtures/triage-golden.json', import.meta.url),
    'utf8',
  ),
) as Golden

const KIND: Record<string, string> = {
  EXACT_DUPLICATE: 'exact',
  LIKELY_DUPLICATE: 'likely',
  RELATED: 'related',
}
const up = <T extends string>(s: string) => s.toUpperCase() as T

function matchFacts(bugId: string, s: Side): MatchFacts {
  return {
    bugId,
    errorSignature: extractErrorSignature(s.text),
    urls: extractUrls(s.text),
    endpoints: extractEndpoints(s.text),
    stackFrames: [],
    components: s.components ?? [],
    stepsKey: stepsFingerprint(s.steps),
    duplicateOfId: null,
    testCaseId: null,
  }
}

describe('triage golden cases', () => {
  it.each(golden.signatures)('signature of $text', ({ text, expected }) => {
    expect(extractErrorSignature(text)).toBe(expected)
  })

  it.each(golden.matches)('$name', ({ a, b, kind, confidence }) => {
    const v = scoreDeterministic(matchFacts('a', a), matchFacts('b', b))
    expect(v && { kind: KIND[v.kind], confidence: v.confidence }).toEqual(
      kind ? { kind, confidence } : null,
    )
  })

  const { bugId, ...fields } = golden.evidence.report
  const input = {
    reports: [
      {
        bugId: bugId!,
        reference: 'B-1',
        title: fields.title!,
        description: '',
        stepsToReproduce: fields.stepsToReproduce ?? '',
        actualResult: fields.actualResult ?? null,
        profile: null,
      },
    ],
    attachments: [],
    comments: [],
    testReports: [],
    matches: [],
  } as unknown as AnalysisInput
  it.each(golden.evidence.cases)('evidence: $name', ({ ref, kept }) => {
    expect(verifiedEvidence(input, [ref]).length).toBe(kept ? 1 : 0)
  })

  it.each(golden.priority)('priority: $name', ({ facts, expected }) => {
    const f: PriorityFacts = {
      issueId: 'iss1',
      members: [
        {
          bugId: 'b1',
          severity: up(facts.severity),
          type: facts.category ? up(facts.category) : null,
          // No reproducibility, reach or executions: AI Studio bugs carry none of them.
          reproducibility: '',
          occurrence: null,
          outOf: null,
          reportedById: 'tester1',
          environment: { browser: null, os: null, device: null },
          missingInfo: [],
          hasAttachment: false,
          hasVideo: false,
        },
      ],
      executions: { fail: 0, blocked: 0, refs: [] },
      recurrenceCount: facts.recurrenceCount ?? 0,
      aiFlags: (facts.flags ?? []).map((flag) => ({
        flag: flag as PriorityFacts['aiFlags'][number]['flag'],
        state: 'ACCEPTED' as const,
        recommendationId: `rec-${flag}`,
        evidence: [],
      })),
      aiSeverity: facts.aiSeverity && {
        severity: up(facts.aiSeverity.severity),
        confidence: facts.aiSeverity.confidence,
        state: 'ACCEPTED',
        recommendationId: 'rec-sev',
      },
      aiPriority: facts.aiPriority && {
        priority: up(facts.aiPriority.priority),
        confidence: facts.aiPriority.confidence,
        state: 'ACCEPTED',
      },
      aiCategory: facts.aiCategory && {
        category: up(facts.aiCategory.category),
        confidence: facts.aiCategory.confidence,
        state: 'PROPOSED',
      },
      aiConfidences: [],
      human: { severity: null, priority: null, status: 'NEW', confirmed: false },
    } as PriorityFacts
    const a = assessPriority(f)
    expect({
      severity: a.recommended.severity.toLowerCase(),
      priority: a.recommended.priority,
      score: a.recommended.score,
      category: a.category?.toLowerCase() ?? null,
    }).toEqual(expected)
  })
})
