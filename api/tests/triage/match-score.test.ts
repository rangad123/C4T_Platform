import { describe, expect, it } from 'vitest'
import {
  scoreDeterministic,
  stepsFingerprint,
  type MatchFacts,
} from '../../src/modules/triage/match/score.js'

function facts(over: Partial<MatchFacts> & { bugId: string }): MatchFacts {
  return {
    errorSignature: null,
    urls: [],
    endpoints: [],
    stackFrames: [],
    components: [],
    stepsKey: null,
    duplicateOfId: null,
    testCaseId: null,
    ...over,
  }
}

const checkoutSteps = stepsFingerprint(
  '1. Log in as "priya@example.com"\n2. Add 3 items to the cart\n3. Click Checkout\n4. Enter card 4111 1111 1111 1111',
)

describe('stepsFingerprint', () => {
  it('ignores numbering, quoted values, numbers and case', () => {
    const other = stepsFingerprint(
      'Step 1: log in as "rahul@example.org"; step 2: add 1 items to the cart; step 3: click checkout; step 4: enter card 5500 0000 0000 0004',
    )
    expect(checkoutSteps).not.toBeNull()
    expect(other).toBe(checkoutSteps)
  })
  it('is null for steps too short to compare', () => {
    expect(stepsFingerprint('open app')).toBeNull()
    expect(stepsFingerprint('')).toBeNull()
    expect(stepsFingerprint(null)).toBeNull()
  })
  it('different steps give different fingerprints', () => {
    expect(stepsFingerprint('1. Open profile\n2. Change avatar\n3. Save')).not.toBe(checkoutSteps)
  })
})

describe('scoreDeterministic', () => {
  const cart500 = 'TypeError: cannot read properties of undefined (reading <str>)'

  it('same error on the same endpoint is an exact duplicate, with the signals explained', () => {
    const a = facts({
      bugId: 'a',
      errorSignature: cart500,
      endpoints: ['POST /api/cart/:id/checkout'],
    })
    const b = facts({
      bugId: 'b',
      errorSignature: cart500,
      endpoints: ['POST /api/cart/:id/checkout', 'GET /api/me'],
    })
    const v = scoreDeterministic(a, b)!
    expect(v.kind).toBe('EXACT_DUPLICATE')
    expect(v.method).toBe('SYSTEM')
    expect(v.candidateBugId).toBe('b')
    expect(v.confidence).toBeGreaterThanOrEqual(95)
    expect(v.signals.map((s) => s.signal).sort()).toEqual(['endpoint', 'errorSignature'])
    expect(v.explanation).toMatch(/same error/)
    expect(v.explanation).toMatch(/POST \/api\/cart\/:id\/checkout/)
  })

  it('same error with the same top of the stack is exact', () => {
    const frames = [
      'CartService.total (cart.ts)',
      'Checkout.submit (checkout.ts)',
      'onClick (button.tsx)',
    ]
    const v = scoreDeterministic(
      facts({ bugId: 'a', errorSignature: cart500, stackFrames: frames }),
      facts({ bugId: 'b', errorSignature: cart500, stackFrames: [...frames, 'extra'] }),
    )!
    expect(v.kind).toBe('EXACT_DUPLICATE')
  })

  it('same error + same page + same steps is exact; same error + same page alone is only likely', () => {
    const base = { errorSignature: cart500, urls: ['https://shop.test/checkout'] }
    expect(
      scoreDeterministic(
        facts({ bugId: 'a', ...base, stepsKey: checkoutSteps }),
        facts({ bugId: 'b', ...base, stepsKey: checkoutSteps }),
      )!.kind,
    ).toBe('EXACT_DUPLICATE')
    expect(
      scoreDeterministic(facts({ bugId: 'a', ...base }), facts({ bugId: 'b', ...base }))!.kind,
    ).toBe('LIKELY_DUPLICATE')
  })

  it('same error alone is a likely duplicate, never exact', () => {
    const v = scoreDeterministic(
      facts({ bugId: 'a', errorSignature: cart500 }),
      facts({ bugId: 'b', errorSignature: cart500 }),
    )!
    expect(v.kind).toBe('LIKELY_DUPLICATE')
    expect(v.confidence).toBeLessThan(95)
  })

  it('same title and description but a different defect is not a duplicate', () => {
    // "Checkout fails" twice: one is a 500 from the payment endpoint, one a
    // validation error on the address form. Only the page is shared.
    const a = facts({
      bugId: 'a',
      errorSignature: 'PaymentGatewayError: upstream timeout after <n>ms',
      endpoints: ['POST /api/payments'],
      urls: ['https://shop.test/checkout'],
    })
    const b = facts({
      bugId: 'b',
      errorSignature: 'ValidationError: postcode is required',
      endpoints: ['POST /api/addresses'],
      urls: ['https://shop.test/checkout'],
    })
    const v = scoreDeterministic(a, b)!
    expect(v.kind).toBe('RELATED')
    expect(v.explanation).toMatch(/errors differ/)
  })

  it('different errors stay related even with the same endpoint and steps', () => {
    const v = scoreDeterministic(
      facts({ bugId: 'a', errorSignature: 'E1', endpoints: ['GET /x'], stepsKey: checkoutSteps }),
      facts({ bugId: 'b', errorSignature: 'E2', endpoints: ['GET /x'], stepsKey: checkoutSteps }),
    )!
    expect(v.kind).toBe('RELATED')
  })

  it('no technical signal means independent (null), whatever the wording', () => {
    expect(
      scoreDeterministic(
        facts({ bugId: 'a', errorSignature: 'E1', endpoints: ['GET /a'] }),
        facts({ bugId: 'b', errorSignature: 'E2', endpoints: ['GET /b'] }),
      ),
    ).toBeNull()
    expect(scoreDeterministic(facts({ bugId: 'a' }), facts({ bugId: 'b' }))).toBeNull()
  })

  it('a report never matches itself', () => {
    const a = facts({ bugId: 'a', errorSignature: cart500, endpoints: ['GET /x'] })
    expect(scoreDeterministic(a, a)).toBeNull()
  })

  it('different wording, same defect: technical facts alone make it exact', () => {
    // Reporter 1: "Cart crashes at checkout". Reporter 2: "Pay button does
    // nothing, console shows an error". The profiles agree on the facts.
    const v = scoreDeterministic(
      facts({
        bugId: 'a',
        errorSignature: cart500,
        endpoints: ['POST /api/cart/:id/checkout'],
        urls: ['https://shop.test/checkout'],
      }),
      facts({ bugId: 'b', errorSignature: cart500, endpoints: ['POST /api/cart/:id/checkout'] }),
    )!
    expect(v.kind).toBe('EXACT_DUPLICATE')
  })

  it('a duplicate link a person made is a likely duplicate', () => {
    const v = scoreDeterministic(facts({ bugId: 'a', duplicateOfId: 'b' }), facts({ bugId: 'b' }))!
    expect(v.kind).toBe('LIKELY_DUPLICATE')
    expect(v.signals[0]!.signal).toBe('relationship')
  })

  it('same stack top without an error signature is a likely duplicate', () => {
    const frames = ['a.ts:f', 'b.ts:g']
    expect(
      scoreDeterministic(
        facts({ bugId: 'a', stackFrames: frames }),
        facts({ bugId: 'b', stackFrames: frames }),
      )!.kind,
    ).toBe('LIKELY_DUPLICATE')
    expect(
      scoreDeterministic(
        facts({ bugId: 'a', stackFrames: ['a.ts:f', 'x'] }),
        facts({ bugId: 'b', stackFrames: ['a.ts:f', 'y'] }),
      )!.kind,
    ).toBe('RELATED')
  })

  it('a component alone is no match (owner, round 8)', () => {
    expect(
      scoreDeterministic(
        facts({ bugId: 'a', components: ['Checkout'] }),
        facts({ bugId: 'b', components: ['checkout'] }),
      ),
    ).toBeNull()
  })

  it('url or test case alone is related with low confidence', () => {
    for (const [x, y] of [
      [{ urls: ['https://shop.test/cart/'] }, { urls: ['https://shop.test/cart'] }],
      [{ testCaseId: 'tc1' }, { testCaseId: 'tc1' }],
    ] as [Partial<MatchFacts>, Partial<MatchFacts>][]) {
      const v = scoreDeterministic(facts({ bugId: 'a', ...x }), facts({ bugId: 'b', ...y }))!
      expect(v.kind).toBe('RELATED')
      expect(v.confidence).toBeLessThanOrEqual(40)
    }
  })
})
