import { z } from 'zod'
import { env } from '../../../config/env.js'
import { logger } from '../../../lib/logger.js'
import {
  analysisOutputSchema,
  compareOutputSchema,
  type AnalysisInput,
  type AnalysisOutput,
  type CompareOutput,
} from '../triage.types.js'
import { verifiedEvidence } from './evidence.js'

/**
 * AI triage through AI Studio, on the paying person's own AI key (COORDINATION.md §3.4).
 * This server holds no AI key and no prompt text: it sends the reports as data and checks the answer.
 * Off unless AI_STUDIO_INTERNAL_ORIGIN and AI_STUDIO_SERVICE_TOKEN are both set. Never logs report text.
 * AI Studio's route hides secrets and personal data before the model reads the reports, so nothing is masked here (unmaskQuotes).
 */

export type AiFailure = 'AI_OFF' | 'NO_KEY' | 'KEY_UNUSABLE' | 'PROVIDER_FAILED' | 'INVALID_OUTPUT'
export type AiResult<T> =
  | { ok: true; model: string; promptVersion: string; output: T }
  | { ok: false; reason: AiFailure; message: string }

/** An AI key the person may use, as AI Studio lists it: never the key itself. */
export interface AiKeyChoice {
  id: string
  label: string
  kind: 'personal' | 'organisational'
  model: string
  status: 'untested' | 'working' | 'failed'
}
export type AiKeys =
  { ok: true; chosenId: string | null; keys: AiKeyChoice[] } | { ok: false; message: string }

export interface TriageAi {
  /** The keys this person may use; with `keyId`, that one first becomes their chosen key. */
  keys(userId: string, keyId?: string): Promise<AiKeys>
  analyse(input: AnalysisInput, ctx: { userId: string }): Promise<AiResult<AnalysisOutput>>
  compare(
    report: AnalysisInput,
    candidates: AnalysisInput[],
    ctx: { userId: string },
  ): Promise<AiResult<CompareOutput>>
}

/** The prompt versions AI Studio runs; it refuses any other. */
export const PROMPT_VERSIONS = { analyse: 'triage-analyse/2', compare: 'triage-compare/3' } as const
export const MAX_INPUT_CHARS = 60_000
const TIMEOUT_MS = 120_000

export const AI_OFF_MESSAGE = 'AI triage is not set up on this server.'
export const TOO_LONG_MESSAGE =
  'These reports are too long for one AI analysis. The triage without AI still stands.'
export const INVALID_MESSAGE =
  'The AI answered in a form that could not be used, so nothing was saved. Try again.'

const answerSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    model: z.string(),
    promptVersion: z.string(),
    text: z.string(),
    /** The answer reached its length limit. */
    cutOff: z.boolean().optional(),
  }),
  z.object({
    ok: z.literal(false),
    reason: z.enum(['NO_KEY', 'KEY_UNUSABLE', 'PROVIDER_FAILED']),
    message: z.string().max(1000),
  }),
])

const fail = (reason: AiFailure, message: string) => ({ ok: false, reason, message }) as const

const keysSchema = z.object({
  chosenId: z.string().nullable(),
  keys: z.array(
    z.object({
      id: z.string(),
      label: z.string().max(200),
      kind: z.enum(['personal', 'organisational']),
      model: z.string().max(200),
      status: z.enum(['untested', 'working', 'failed']),
    }),
  ),
})

/** The first JSON object in a model's answer: skips `<think>` text and code fences, and stops where that object closes, so a repeated object or trailing prose does not spoil it. */
export function jsonOf(text: string): unknown {
  const body = text.replace(/<think>[\s\S]*?<\/think>/gi, '')
  const start = body.indexOf('{')
  let depth = 0
  let inString = false
  for (let i = start; i >= 0 && i < body.length; i++) {
    const c = body[i]
    if (inString) {
      if (c === '\\') i++
      else if (c === '"') inString = false
    } else if (c === '"') inString = true
    else if (c === '{') depth++
    else if (c === '}' && --depth === 0) {
      try {
        return JSON.parse(body.slice(start, i + 1))
      } catch {
        return undefined
      }
    }
  }
  return undefined
}

/** Each kind is read on its own and the invalid ones are left out, like a kind the model had no answer for, so one bad item does not lose the rest. */
const analysisAnswer = z.record(z.unknown()).transform((answer, ctx) => {
  const kept: Record<string, unknown> = {}
  for (const [kind, item] of Object.entries(analysisOutputSchema.shape)) {
    const read = item.safeParse(answer[kind])
    if (read.success && read.data !== undefined) kept[kind] = read.data
  }
  if (Object.keys(kept).length === 0) {
    ctx.addIssue({ code: 'custom', message: 'No usable item.' })
    return z.NEVER
  }
  return kept
})

const MASK = /\[(?:email )?hidden\]/
const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')

/**
 * AI Studio hides secrets and e-mails before the model reads the reports, so a quote may say "[hidden]" where the report has the
 * value. A mask at either end is dropped, and one inside is read as "some text", so the quote becomes the report's own words and
 * the evidence check (evidence.ts) still finds it. A quote that matches nothing in what was sent stays as it is and fails that check.
 */
export function unmaskQuotes<T>(output: T, sent: unknown): T {
  const texts: string[] = []
  const collect = (v: unknown): void => {
    if (typeof v === 'string') texts.push(v)
    else if (v && typeof v === 'object') Object.values(v).forEach(collect)
  }
  collect(sent)
  const unmask = (quote: string): string => {
    const parts = quote.split(MASK).map((p) => p.trim())
    while (parts.length > 1 && !parts[0]) parts.shift()
    while (parts.length > 1 && !parts[parts.length - 1]) parts.pop()
    if (parts.length === 1) return parts[0] === undefined || parts[0] === '' ? quote : parts[0]
    const re = new RegExp(parts.map(escaped).join('[\\s\\S]{1,500}?'), 'i')
    for (const t of texts) {
      const m = re.exec(t)
      if (m) return m[0]
    }
    return quote
  }
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk)
    if (!v || typeof v !== 'object') return v
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => [
        k,
        k === 'quote' && typeof x === 'string' && MASK.test(x) ? unmask(x) : walk(x),
      ]),
    )
  }
  return walk(output) as T
}

export function aiStudioTriageAi(o: {
  origin: string
  token: string
  fetch?: typeof fetch
}): TriageAi {
  const doFetch = o.fetch ?? fetch
  const url = new URL('/api/internal/c4t/triage-ai', o.origin).toString()
  const keysUrl = new URL('/api/internal/c4t/ai-keys', o.origin).toString()

  async function ask<T>(
    task: keyof typeof PROMPT_VERSIONS,
    data: unknown,
    userId: string,
    schema: z.ZodType<T, z.ZodTypeDef, unknown>,
    retry = true,
    shorter = false,
  ): Promise<AiResult<T>> {
    const input = JSON.stringify(data)
    if (input.length > MAX_INPUT_CHARS) return fail('PROVIDER_FAILED', TOO_LONG_MESSAGE)
    let status: number
    let body: unknown
    try {
      const res = await doFetch(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${o.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          c4tUserId: userId,
          task,
          promptVersion: PROMPT_VERSIONS[task],
          input,
          ...(shorter ? { shorter } : {}),
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      status = res.status
      body = await res.json().catch(() => undefined)
    } catch {
      return fail('PROVIDER_FAILED', 'AI Studio could not be reached. Try again later.')
    }
    if (status === 401 || status === 404) {
      logger.warn(
        { status },
        'AI Studio refused the triage call: check AI_STUDIO_SERVICE_TOKEN and AI_STUDIO_INTERNAL_ORIGIN',
      )
      return fail('AI_OFF', 'AI Studio did not accept this server for AI triage.')
    }
    if (status === 429)
      return fail(
        'PROVIDER_FAILED',
        'Too many AI triage requests for this person. Try again in a minute.',
      )
    const answer = answerSchema.safeParse(body)
    if (status !== 200 || !answer.success) {
      logger.warn({ status }, 'AI Studio answered the triage call unexpectedly')
      return fail('PROVIDER_FAILED', 'AI Studio could not run the AI triage. Try again later.')
    }
    if (!answer.data.ok) return fail(answer.data.reason, answer.data.message)
    const parsed = schema.safeParse(jsonOf(answer.data.text))
    // A model sometimes answers in the wrong form, or past its length limit; once more (asked to be shorter) usually gets a usable one.
    if (!parsed.success)
      return retry
        ? ask(task, data, userId, schema, false, answer.data.cutOff === true)
        : fail('INVALID_OUTPUT', INVALID_MESSAGE)
    return {
      ok: true,
      model: answer.data.model,
      promptVersion: answer.data.promptVersion,
      output: unmaskQuotes(parsed.data, data),
    }
  }

  return {
    async keys(userId, keyId) {
      let status: number
      let body: unknown
      try {
        const res = await doFetch(keysUrl, {
          method: 'POST',
          headers: { authorization: `Bearer ${o.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ c4tUserId: userId, ...(keyId ? { keyId } : {}) }),
          // Listing sits on page loads, so it gives up sooner than choosing a key.
          signal: AbortSignal.timeout(keyId ? 15_000 : 4_000),
        })
        status = res.status
        body = await res.json().catch(() => undefined)
      } catch {
        return { ok: false, message: 'AI Studio could not be reached. Try again later.' }
      }
      if (status === 404 && keyId)
        return { ok: false, message: 'That AI key is not available to you.' }
      const parsed = keysSchema.safeParse(body)
      if (status !== 200 || !parsed.success) {
        return { ok: false, message: 'AI Studio could not list your AI keys. Try again later.' }
      }
      return { ok: true, ...parsed.data }
    },
    analyse: (input, ctx) => ask('analyse', input, ctx.userId, analysisAnswer),
    async compare(report, candidates, ctx) {
      const r = await ask('compare', { report, candidates }, ctx.userId, compareOutputSchema)
      if (!r.ok) return r
      // Only verdicts about a candidate that was sent that quote that candidate; a duplicate claim must quote the report too.
      const verdicts = r.output.verdicts.flatMap((v) => {
        const candidate = candidates.find((c) =>
          c.reports.some((x) => x.bugId === v.candidateBugId),
        )
        if (!candidate) return []
        const own = verifiedEvidence(report, v.evidence)
        const theirs = verifiedEvidence(candidate, v.evidence)
        if (!theirs.length || (v.kind.endsWith('_DUPLICATE') && !own.length)) return []
        return [{ ...v, evidence: [...own, ...theirs] }]
      })
      return { ...r, output: { verdicts } }
    },
  }
}

const offAi: TriageAi = {
  keys: () => Promise.resolve({ ok: false, message: AI_OFF_MESSAGE }),
  analyse: () => Promise.resolve(fail('AI_OFF', AI_OFF_MESSAGE)),
  compare: () => Promise.resolve(fail('AI_OFF', AI_OFF_MESSAGE)),
}

let testAi: TriageAi | null = null

/** Tests only: a scripted TriageAi instead of AI Studio; null restores the real one. */
export function setTriageAiForTests(fake: TriageAi | null): void {
  if (process.env.NODE_ENV !== 'test') throw new Error('The triage AI override is for tests only')
  testAi = fake
}

export function getTriageAi(): TriageAi {
  if (testAi) return testAi
  const origin = env.AI_STUDIO_INTERNAL_ORIGIN
  const token = env.AI_STUDIO_SERVICE_TOKEN
  if (!origin || !token || token.length < 32) return offAi
  return aiStudioTriageAi({ origin, token })
}
