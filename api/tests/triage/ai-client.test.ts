import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  aiStudioTriageAi,
  getTriageAi,
  MAX_INPUT_CHARS,
} from '../../src/modules/triage/ai/client.js'
import { verifiedEvidence, verifiedItems } from '../../src/modules/triage/ai/evidence.js'
import type { AnalysisInput, AnalysisOutput } from '../../src/modules/triage/triage.types.js'

/**
 * The AI Studio client against a loopback stand-in for AI Studio's triage route (no real AI Studio,
 * no provider), and the evidence check that keeps a model from citing what it was not shown.
 */

const TOKEN = 't'.repeat(40)

function inputOf(over: Partial<AnalysisInput> = {}): AnalysisInput {
  return {
    projectId: 'proj-1',
    issueId: 'issue-1',
    reports: [
      {
        bugId: 'bug-1',
        reference: 'BUG-1',
        createdAt: new Date('2026-11-01T00:00:00Z'),
        severity: 'HIGH',
        status: 'NEW',
        title: 'Checkout fails',
        description: 'Pressing Pay shows "Error 500: cart not found".',
        preCondition: null,
        stepsToReproduce: '1. Add an item\n2. Press Pay',
        expectedResult: 'Order placed',
        actualResult: 'Error 500: cart not found',
        featureName: 'Checkout',
        profile: null,
      },
    ],
    attachments: [
      { id: 'att-1', bugId: 'bug-1', kind: 'image', mime: 'image/png', name: 'pay.png' },
    ],
    comments: [{ id: 'com-1', bugId: 'bug-1', body: 'Happens on Safari only.' }],
    testReports: [],
    matches: [],
    ...over,
  }
}

const item = (value: unknown, evidence: unknown[], confidence = 70) => ({
  value,
  rationale: 'Because the report says so.',
  evidence,
  confidence,
})
const goodOutput = {
  SUMMARY: item({ text: 'Paying fails with a missing cart.' }, [
    { type: 'bug', id: 'bug-1', field: 'actualResult', quote: 'Error 500: cart not found' },
  ]),
  SEVERITY: item(
    { severity: 'CRITICAL' },
    [{ type: 'bug', id: 'bug-1', field: 'severity', quote: 'HIGH' }],
    40,
  ),
}

let server: http.Server
let origin = ''
let seen: { headers: http.IncomingHttpHeaders; body: any }[] = []
let reply: { status: number; body: unknown } = { status: 200, body: {} }
/** Replies for the next calls, one each, before `reply` takes over. */
let queue: (typeof reply)[] = []

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      seen.push({ headers: req.headers, body: raw ? JSON.parse(raw) : null })
      const next = queue.shift() ?? reply
      res
        .writeHead(next.status, { 'content-type': 'application/json' })
        .end(JSON.stringify(next.body))
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => new Promise((r) => server.close(r)))
beforeEach(() => {
  seen = []
  queue = []
})

const ai = () => aiStudioTriageAi({ origin, token: TOKEN })
const okText = (text: string) => ({
  status: 200,
  body: { ok: true, model: 'anthropic/claude-x', promptVersion: 'triage-analyse/2', text },
})

describe('analyse through AI Studio', () => {
  it('sends the payer, the task and the reports as data with the service token, and returns the checked output', async () => {
    reply = okText('```json\n' + JSON.stringify(goodOutput) + '\n```')
    const r = await ai().analyse(inputOf(), { userId: 'pm-1' })
    expect(r).toMatchObject({
      ok: true,
      model: 'anthropic/claude-x',
      promptVersion: 'triage-analyse/2',
    })
    if (r.ok) {
      expect(r.output.SEVERITY?.value).toEqual({ severity: 'CRITICAL' })
      expect(r.output.SEVERITY?.confidence).toBe(40)
    }
    expect(seen).toHaveLength(1)
    expect(seen[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`)
    expect(seen[0]!.body).toMatchObject({
      c4tUserId: 'pm-1',
      task: 'analyse',
      promptVersion: 'triage-analyse/2',
    })
    // No prompt text goes from here: AI Studio holds the prompts.
    expect(Object.keys(seen[0]!.body).sort()).toEqual([
      'c4tUserId',
      'input',
      'promptVersion',
      'task',
    ])
    expect(JSON.parse(seen[0]!.body.input).reports[0].bugId).toBe('bug-1')
  })

  it('refuses an answer that is not JSON, or JSON of the wrong shape', async () => {
    reply = okText('I think it is a backend bug.')
    expect(await ai().analyse(inputOf(), { userId: 'pm-1' })).toMatchObject({
      ok: false,
      reason: 'INVALID_OUTPUT',
    })
    reply = okText(
      JSON.stringify({
        SEVERITY: item({ severity: 'APOCALYPTIC' }, [{ type: 'bug', id: 'bug-1' }]),
      }),
    )
    expect(await ai().analyse(inputOf(), { userId: 'pm-1' })).toMatchObject({
      ok: false,
      reason: 'INVALID_OUTPUT',
    })
    reply = okText(JSON.stringify({ SUMMARY: item({ text: 'x' }, []) }))
    expect(await ai().analyse(inputOf(), { userId: 'pm-1' })).toMatchObject({
      ok: false,
      reason: 'INVALID_OUTPUT',
    })
    reply = okText(
      JSON.stringify({ SUMMARY: item({ text: 'x' }, [{ type: 'bug', id: 'bug-1' }], 101) }),
    )
    expect(await ai().analyse(inputOf(), { userId: 'pm-1' })).toMatchObject({
      ok: false,
      reason: 'INVALID_OUTPUT',
    })
  })

  it('reads the answer past reasoning text, a code fence, a repeated object and trailing words', async () => {
    const json = JSON.stringify(goodOutput)
    for (const text of [
      `<think>The shape is { "SUMMARY": { "value": 1 } } and then }</think>\n${json}`,
      '```json\n' + json + '\n```\nHope that helps {',
      `${json}\n${json}`,
    ]) {
      reply = okText(text)
      const r = await ai().analyse(inputOf(), { userId: 'pm-1' })
      expect(r.ok && r.output.SEVERITY?.value).toEqual({ severity: 'CRITICAL' })
    }
  })

  it('keeps the kinds that are valid when another is not, and fails only when none is', async () => {
    reply = okText(
      JSON.stringify({
        SUMMARY: { text: 'No value wrapper.', evidence: [{ type: 'bug', id: 'bug-1' }] },
        SEVERITY: goodOutput.SEVERITY,
      }),
    )
    const r = await ai().analyse(inputOf(), { userId: 'pm-1' })
    expect(r.ok && Object.keys(r.output)).toEqual(['SEVERITY'])
  })

  it('asks once more when the first answer cannot be used, and not a third time', async () => {
    queue = [okText('Sorry, no JSON.'), okText(JSON.stringify(goodOutput))]
    expect(await ai().analyse(inputOf(), { userId: 'pm-1' })).toMatchObject({ ok: true })
    expect(seen).toHaveLength(2)
    seen = []
    reply = okText('Still no JSON.')
    expect(await ai().analyse(inputOf(), { userId: 'pm-1' })).toMatchObject({
      ok: false,
      reason: 'INVALID_OUTPUT',
    })
    expect(seen).toHaveLength(2)
  })

  it('asks for a shorter answer when AI Studio says the last one was cut off', async () => {
    const cut = {
      ...okText('{"SUMMARY": {"value'),
      body: { ...okText('').body, text: '{"SUMMARY": {"value', cutOff: true },
    }
    queue = [cut, okText(JSON.stringify(goodOutput))]
    expect(await ai().analyse(inputOf(), { userId: 'pm-1' })).toMatchObject({ ok: true })
    expect(seen.map((s) => s.body.shorter)).toEqual([undefined, true])
    // A cut-off answer that already holds the whole object is used as it is.
    seen = []
    queue = [{ ...cut, body: { ...cut.body, text: JSON.stringify(goodOutput) + '{"SUMM' } }]
    expect(await ai().analyse(inputOf(), { userId: 'pm-1' })).toMatchObject({ ok: true })
    expect(seen).toHaveLength(1)
  })

  it("a quote with what AI Studio hid still passes the evidence check, as the report's own words", async () => {
    const input = inputOf()
    input.reports[0]!.description = 'Signed in as dana@shop.example, then Pay shows the error.'
    const masked = {
      type: 'bug',
      id: 'bug-1',
      field: 'description',
      quote: 'Signed in as [email hidden], then Pay',
    }
    const edge = {
      type: 'bug',
      id: 'bug-1',
      field: 'description',
      quote: '[email hidden], then Pay shows',
    }
    const invented = {
      type: 'bug',
      id: 'bug-1',
      field: 'description',
      quote: 'Logged out as [hidden] twice',
    }
    reply = okText(
      JSON.stringify({ SUMMARY: item({ text: 'Pay fails.' }, [masked, edge, invented]) }),
    )
    const r = await ai().analyse(input, { userId: 'pm-1' })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const kept = verifiedItems(input, r.output).find((i) => i.kind === 'SUMMARY')!.evidence
    expect(kept.map((e) => e.quote)).toEqual([
      'Signed in as dana@shop.example, then Pay',
      ', then Pay shows',
    ])
  })

  it("passes AI Studio's plain refusal through (no key: no other key is tried)", async () => {
    reply = {
      status: 200,
      body: {
        ok: false,
        reason: 'NO_KEY',
        message: 'AI is not available for this work: the person who started it has no AI key.',
      },
    }
    const r = await ai().analyse(inputOf(), { userId: 'pm-1' })
    expect(r).toEqual({
      ok: false,
      reason: 'NO_KEY',
      message: 'AI is not available for this work: the person who started it has no AI key.',
    })
    expect(seen).toHaveLength(1)
  })

  it('says AI is off when AI Studio refuses the token, and failed when it cannot be reached or answers oddly', async () => {
    reply = { status: 401, body: { error: 'no' } }
    expect(await ai().analyse(inputOf(), { userId: 'pm-1' })).toMatchObject({
      ok: false,
      reason: 'AI_OFF',
    })
    reply = { status: 500, body: { error: 'boom' } }
    expect(await ai().analyse(inputOf(), { userId: 'pm-1' })).toMatchObject({
      ok: false,
      reason: 'PROVIDER_FAILED',
    })
    reply = { status: 429, body: { error: 'slow down' } }
    expect(await ai().analyse(inputOf(), { userId: 'pm-1' })).toMatchObject({
      ok: false,
      reason: 'PROVIDER_FAILED',
    })
    const down = aiStudioTriageAi({ origin: 'http://127.0.0.1:1', token: TOKEN })
    expect(await down.analyse(inputOf(), { userId: 'pm-1' })).toMatchObject({
      ok: false,
      reason: 'PROVIDER_FAILED',
    })
  })

  it('does not send reports longer than AI Studio takes', async () => {
    const long = inputOf({
      comments: [{ id: 'c', bugId: 'bug-1', body: 'x'.repeat(MAX_INPUT_CHARS) }],
    })
    expect(await ai().analyse(long, { userId: 'pm-1' })).toMatchObject({
      ok: false,
      reason: 'PROVIDER_FAILED',
    })
    expect(seen).toHaveLength(0)
  })
})

describe('AI keys through AI Studio', () => {
  const key = { id: 'k1', label: 'Mine', kind: 'personal', model: 'm', status: 'working' }

  it('asks for the person’s keys with the service token and returns the list', async () => {
    reply = { status: 200, body: { chosenId: 'k1', keys: [key] } }
    expect(await ai().keys('pm-1')).toEqual({ ok: true, chosenId: 'k1', keys: [key] })
    expect(seen[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`)
    expect(seen[0]!.body).toEqual({ c4tUserId: 'pm-1' })
  })

  it('sends the key to choose, says plainly when it is not theirs, and when AI Studio cannot answer', async () => {
    reply = { status: 200, body: { chosenId: 'k1', keys: [key] } }
    await ai().keys('pm-1', 'k1')
    expect(seen[0]!.body).toEqual({ c4tUserId: 'pm-1', keyId: 'k1' })
    reply = { status: 404, body: { error: 'x' } }
    expect(await ai().keys('pm-1', 'other')).toEqual({
      ok: false,
      message: 'That AI key is not available to you.',
    })
    reply = { status: 200, body: { keys: 'not a list' } }
    expect(await ai().keys('pm-1')).toMatchObject({ ok: false })
  })
})

describe('compare through AI Studio', () => {
  const candidate = inputOf({
    issueId: 'issue-2',
    reports: [
      {
        ...inputOf().reports[0]!,
        bugId: 'bug-2',
        reference: 'BUG-2',
        actualResult: 'Error 500: cart not found again',
      },
    ],
    attachments: [],
    comments: [],
  })
  const verdict = (candidateBugId: string, evidence: unknown[]) => ({
    candidateBugId,
    kind: 'LIKELY_DUPLICATE',
    confidence: 80,
    explanation: 'Same error on pay.',
    evidence,
  })

  it('keeps only verdicts about candidates that were sent, citing rows that were sent', async () => {
    reply = okText(
      JSON.stringify({
        verdicts: [
          verdict('bug-2', [
            { type: 'bug', id: 'bug-1', field: 'actualResult', quote: 'cart not found' },
            { type: 'bug', id: 'bug-2', field: 'actualResult', quote: 'cart not found again' },
          ]),
          verdict('bug-99', [{ type: 'bug', id: 'bug-1' }]),
          verdict('bug-2', [{ type: 'comment', id: 'com-404' }]),
        ],
      }),
    )
    const r = await ai().compare(inputOf(), [candidate], { userId: 'pm-1' })
    expect(r.ok && r.output.verdicts.map((v) => v.candidateBugId)).toEqual(['bug-2'])
    expect(seen[0]!.body.task).toBe('compare')
    expect(seen[0]!.body.promptVersion).toBe('triage-compare/3')
  })

  it('drops a verdict that does not quote the candidate, and a duplicate claim that does not quote the report', async () => {
    const subjectOnly = [
      { type: 'bug', id: 'bug-1', field: 'actualResult', quote: 'Error 500: cart not found' },
    ]
    const candidateOnly = [
      { type: 'bug', id: 'bug-2', field: 'actualResult', quote: 'cart not found again' },
    ]
    reply = okText(
      JSON.stringify({
        verdicts: [
          { ...verdict('bug-2', subjectOnly), confidence: 95 },
          verdict('bug-2', candidateOnly),
          { ...verdict('bug-2', candidateOnly), kind: 'RELATED' },
        ],
      }),
    )
    const r = await ai().compare(inputOf(), [candidate], { userId: 'pm-1' })
    expect(r.ok && r.output.verdicts.map((v) => v.kind)).toEqual(['RELATED'])
  })
})

describe('evidence check', () => {
  const input = inputOf()
  it('keeps refs to rows of the input whose quote is really there', () => {
    const refs = [
      {
        type: 'bug' as const,
        id: 'bug-1',
        field: 'actualResult',
        quote: 'error 500:  CART not found',
      },
      { type: 'comment' as const, id: 'com-1', field: 'body', quote: 'Safari only' },
      { type: 'attachment' as const, id: 'att-1', field: 'name', quote: 'pay.png' },
    ]
    expect(verifiedEvidence(input, refs)).toEqual(refs)
  })

  it('drops refs to rows that were not shown, to fields they do not have, without a quote in the named field', () => {
    expect(
      verifiedEvidence(input, [
        { type: 'bug', id: 'bug-other' },
        { type: 'comment', id: 'att-1' },
        { type: 'bug', id: 'bug-1', field: 'password' },
        { type: 'bug', id: 'bug-1', field: 'title', quote: 'cart not found' },
        { type: 'comment', id: 'com-1', field: 'body', quote: 'Chrome only' },
        // Naming a field, or quoting without one, proves nothing.
        { type: 'bug', id: 'bug-1', field: 'actualResult' },
        { type: 'bug', id: 'bug-1', quote: 'cart not found' },
      ]),
    ).toEqual([])
  })

  it('drops a recommendation left without real evidence and keeps the rest with their confidence', () => {
    const out: AnalysisOutput = {
      ...(goodOutput as AnalysisOutput),
      ROOT_CAUSE: item({ hypothesis: 'The cart service is down.' }, [
        { type: 'testReport', id: 'tr-invented' },
      ]) as AnalysisOutput['ROOT_CAUSE'],
    }
    const kept = verifiedItems(input, out)
    expect(kept.map((k) => k.kind).sort()).toEqual(['SEVERITY', 'SUMMARY'])
    expect(kept.find((k) => k.kind === 'SEVERITY')?.confidence).toBe(40)
  })
})

describe('getTriageAi', () => {
  it('is off without AI_STUDIO_INTERNAL_ORIGIN', async () => {
    expect(await getTriageAi().analyse(inputOf(), { userId: 'pm-1' })).toEqual({
      ok: false,
      reason: 'AI_OFF',
      message: 'AI triage is not set up on this server.',
    })
  })
})
