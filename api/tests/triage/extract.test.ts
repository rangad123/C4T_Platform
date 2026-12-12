import { describe, it, expect } from 'vitest'
import {
  extractFacts,
  extractErrorSignature,
  extractEndpoints,
  extractUrls,
  extractStackFrames,
  normaliseSteps,
  evidenceKind,
  splitBrowser,
  contentHashOf,
} from '../../src/modules/triage/ingest/extract.js'
import { scoreDeterministic } from '../../src/modules/triage/match/score.js'
import type { BugForTriage } from '../../src/modules/triage/triage.types.js'

/** A report as the tester form stores it (bugs.schema.ts createBugSchema), with only what that form requires. */
function report(over: Partial<BugForTriage> = {}): BugForTriage {
  return {
    id: 'cbug000000000000000000001',
    projectId: 'cproj00000000000000000001',
    reference: 'BUG-2026-00417',
    severity: 'MEDIUM',
    status: 'NEW',
    type: null,
    duplicateOfId: null,
    createdAt: new Date('2026-11-20T09:00:00Z'),
    title: 'Checkout fails when applying a coupon',
    description:
      'Applying the coupon SAVE10 on the cart page shows an error and the total is unchanged.',
    preCondition: null,
    stepsToReproduce:
      '1. Log in as a returning customer\n2. Add any item to the cart\n3. Enter SAVE10 and press Apply',
    expectedResult: 'The total drops by 10 percent.',
    actualResult: 'A red banner says "Something went wrong" and the total is unchanged.',
    reproducibility: 'ALWAYS',
    occurrence: null,
    outOf: null,
    videoUrl: null,
    deviceModel: null,
    osName: null,
    osVersion: null,
    browser: null,
    appVersion: null,
    networkType: null,
    featureName: null,
    attachments: [],
    testReports: [],
    ...over,
  }
}

describe('extractFacts: never invents', () => {
  it('leaves environment empty and flags it when the report states none', () => {
    const f = extractFacts(report())
    expect(f.environment).toEqual({
      browser: null,
      browserVersion: null,
      os: null,
      osVersion: null,
      device: null,
      appVersion: null,
      network: null,
    })
    expect(f.missingInfo).toContain('environment')
    expect(f.missingInfo).toContain('evidence')
    expect(f.errorSignature).toBeNull()
    expect(f.stackFrames).toEqual([])
    expect(f.endpoints).toEqual([])
    expect(f.components).toEqual([])
    expect(f.testCaseId).toBeNull()
    expect(f.testReportId).toBeNull()
  })

  it('flags steps, expected and actual when a legacy report left them empty or as placeholders', () => {
    const f = extractFacts(
      report({ stepsToReproduce: '', expectedResult: 'N/A', actualResult: null, description: '-' }),
    )
    expect(f.missingInfo).toEqual(expect.arrayContaining(['steps', 'expected', 'actual']))
    expect(f.stepsKey).toBeNull()
  })

  it('does not flag what the report does state', () => {
    const f = extractFacts(
      report({
        browser: 'Chrome 120.0.6099.109',
        osName: 'Windows',
        osVersion: '11',
        attachments: [
          {
            fileId: 'cfile1',
            mime: 'image/png',
            sizeBytes: 48211,
            name: 'banner.png',
            caption: null,
          },
        ],
      }),
    )
    expect(f.missingInfo).toEqual([])
  })

  it('flags reproducibility when "sometimes" comes without how often', () => {
    expect(extractFacts(report({ reproducibility: 'SOMETIMES' })).missingInfo).toContain(
      'reproducibility',
    )
    expect(
      extractFacts(report({ reproducibility: 'SOMETIMES', occurrence: 3, outOf: 5 })).missingInfo,
    ).not.toContain('reproducibility')
    expect(extractFacts(report()).missingInfo).not.toContain('reproducibility')
  })
})

describe('environment', () => {
  it('takes the bug fields, splitting the browser version off the name', () => {
    const f = extractFacts(
      report({
        browser: 'Safari 17.2',
        osName: 'iOS',
        osVersion: '17.2.1',
        deviceModel: 'iPhone 14 Pro',
        appVersion: '4.12.0 (build 881)',
        networkType: '4G',
      }),
    )
    expect(f.environment).toEqual({
      browser: 'Safari',
      browserVersion: '17.2',
      os: 'iOS',
      osVersion: '17.2.1',
      device: 'iPhone 14 Pro',
      appVersion: '4.12.0 (build 881)',
      network: '4G',
    })
  })

  it('keeps a browser name without a version as name only', () => {
    expect(splitBrowser('Firefox')).toEqual({ browser: 'Firefox', version: null })
    expect(splitBrowser('Microsoft Edge 119')).toEqual({
      browser: 'Microsoft Edge',
      version: '119',
    })
  })

  it('uses a linked execution only when the bug is silent and the execution names one value', () => {
    const tr = (browsers: string | null, devices: string | null) => ({
      id: 'ctr1',
      testCaseId: 'ctc1',
      browsers,
      devices,
      result: 'FAIL',
      notes: null,
    })
    const one = extractFacts(report({ testReports: [tr('Chrome 119', 'Pixel 7')] }))
    expect(one.environment.browser).toBe('Chrome')
    expect(one.environment.browserVersion).toBe('119')
    expect(one.environment.device).toBe('Pixel 7')

    // "Chrome, Firefox" does not say which one the bug happened on.
    const many = extractFacts(
      report({ testReports: [tr('Chrome, Firefox', 'Pixel 7; Galaxy S23')] }),
    )
    expect(many.environment.browser).toBeNull()
    expect(many.environment.device).toBeNull()

    const bugWins = extractFacts(
      report({ browser: 'Edge 120', testReports: [tr('Chrome 119', null)] }),
    )
    expect(bugWins.environment.browser).toBe('Edge')
  })
})

describe('error signature', () => {
  it('normalises a JS exception so ids and numbers do not split duplicates; the property read stays', () => {
    const a = extractErrorSignature(
      "Console shows: Uncaught TypeError: Cannot read properties of undefined (reading 'total') at cart.js:120",
    )
    const b = extractErrorSignature(
      "TypeError: Cannot read properties of undefined (reading 'items')",
    )
    expect(a).toBe("typeerror: cannot read properties of undefined (reading 'total') at cart.js:#")
    expect(b).toBe("typeerror: cannot read properties of undefined (reading 'items')")
  })

  it('collapses order ids and numbers in a Java exception message', () => {
    const a = extractErrorSignature(
      'java.lang.IllegalStateException: Order 48213 not found for user 7f3c9a2b4e1d',
    )
    const b = extractErrorSignature(
      'java.lang.IllegalStateException: Order 991 not found for user 0a9b8c7d6e5f',
    )
    expect(a).toBe('java.lang.illegalstateexception: order # not found for user <hex>')
    expect(a).toBe(b)
  })

  it('reads HTTP failure statuses only when the text says it is a status', () => {
    expect(extractErrorSignature('The save button returns 500 Internal Server Error')).toBe(
      'http 500 internal server error',
    )
    expect(extractErrorSignature('Network tab: status code 404')).toBe('http 404')
    expect(extractErrorSignature('The cart shows 404 items')).toBeNull()
    expect(extractErrorSignature('Price shows 499 instead of 449')).toBeNull()
  })

  it('reads browser and system error codes, not ticket references', () => {
    expect(extractErrorSignature('Page shows ERR_CONNECTION_REFUSED after login')).toBe(
      'err_connection_refused',
    )
    expect(extractErrorSignature('Upload log: ECONNRESET while sending')).toBe('econnreset')
    expect(extractErrorSignature('Same as BUG-2026-00417 and PROJ-1234')).toBeNull()
  })

  it('prefers the actual result over the description', () => {
    const f = extractFacts(
      report({
        description: 'Earlier we saw ERR_NETWORK_CHANGED on this page.',
        actualResult: 'RangeError: Maximum call stack size exceeded',
      }),
    )
    expect(f.errorSignature).toBe('rangeerror: maximum call stack size exceeded')
  })
})

describe('urls, endpoints, components', () => {
  it('collapses ids in paths and drops query strings', () => {
    expect(
      extractUrls(
        'Open https://Shop.Example.com/orders/48213/invoice?download=1 and https://shop.example.com/orders/99/invoice.',
      ),
    ).toEqual(['https://shop.example.com/orders/:id/invoice'])
  })

  it('takes endpoints only where a method is named', () => {
    const text =
      'Network tab: POST /api/v1/cart/clx9k2m3n0000abcd1234efgh/coupons -> 500. Page https://shop.example.com/cart'
    expect(extractEndpoints(text)).toEqual(['POST /api/v1/cart/:id/coupons'])
  })

  it('builds components from the feature name and path segments only', () => {
    const f = extractFacts(
      report({
        featureName: 'Checkout',
        actualResult: 'POST /api/cart/12/coupons failed with HTTP 500',
      }),
    )
    expect(f.components).toEqual(['checkout', 'cart', 'coupons'])
    expect(f.endpoints).toEqual(['POST /api/cart/:id/coupons'])
  })
})

describe('stack frames', () => {
  it('keeps the top five frames without line numbers or bundle hashes', () => {
    const trace = [
      'TypeError: Cannot read properties of null (reading "id")',
      '    at applyCoupon (https://shop.example.com/static/js/main.3f9a1c2b.js:2:41822)',
      '    at onClick (https://shop.example.com/static/js/main.3f9a1c2b.js:2:39001)',
      '    at HTMLButtonElement.dispatch (https://shop.example.com/static/js/vendor.88aa77bb.js:1:5012)',
      '    at https://shop.example.com/static/js/vendor.88aa77bb.js:1:4800',
      '    at invokeGuarded (react-dom.js:4161:14)',
      '    at batchedUpdates (react-dom.js:9001:7)',
    ].join('\n')
    expect(extractStackFrames(trace)).toEqual([
      'applyCoupon (/static/js/main.<hash>.js)',
      'onClick (/static/js/main.<hash>.js)',
      'HTMLButtonElement.dispatch (/static/js/vendor.<hash>.js)',
      'invokeGuarded (react-dom.js)',
      'batchedUpdates (react-dom.js)',
    ])
  })

  it('two different crashes in one minified bundle are not exact duplicates', () => {
    const crash = (bugId: string, page: string, steps: string, col: number) =>
      extractFacts(
        report({
          id: bugId,
          stepsToReproduce: steps,
          actualResult: [
            `Broken on https://shop.example.com/${page}`,
            "Uncaught TypeError: Cannot read properties of undefined (reading 'price')",
            `    at https://shop.example.com/static/js/main.3f9a1c2b.js:2:${col}`,
            `    at a (https://shop.example.com/static/js/main.3f9a1c2b.js:2:${col + 500})`,
            '    at Object.e (https://shop.example.com/static/js/vendor.88aa77bb.js:1:4800)',
          ].join('\n'),
        }),
      )
    const a = crash('a', 'cart', '1. Open the cart\n2. Change the quantity of an item', 11873)
    const b = crash('b', 'profile', '1. Open the profile\n2. Upload a new photo and save', 20411)
    expect(a.stackFrames).toEqual([])
    expect(a.urls).toEqual(['https://shop.example.com/cart'])
    expect(a.components).toEqual(['cart'])
    expect(scoreDeterministic(a, b)?.kind).not.toBe('EXACT_DUPLICATE')
  })

  it('reads Java and Python frames', () => {
    expect(
      extractStackFrames('at com.shop.cart.CouponService.apply(CouponService.java:88)\n'),
    ).toEqual(['com.shop.cart.CouponService.apply (CouponService.java)'])
    expect(
      extractStackFrames('Traceback:\n  File "/srv/app/cart/views.py", line 42, in apply_coupon\n'),
    ).toEqual(['apply_coupon (/srv/app/cart/views.py)'])
  })

  it('takes frames from the first field that quotes a trace, not a mix of two traces', () => {
    expect(
      extractStackFrames('    at applyCoupon (cart.js:10:2)', '    at oldHandler (legacy.js:1:1)'),
    ).toEqual(['applyCoupon (cart.js)'])
  })

  it('is empty when the report quotes no trace', () => {
    expect(extractStackFrames('Click at the top of the page and wait.')).toEqual([])
  })
})

describe('steps', () => {
  it('drops numbering and bullets, collapses values', () => {
    expect(
      normaliseSteps('1. Log in as user 4412\n2) Add item SKU-88 to cart\n- Press "Apply"'),
    ).toEqual(['log in as user #', 'add item sku-# to cart', "press 'apply'"])
  })

  it('splits steps written on one line', () => {
    expect(normaliseSteps('1. Open the cart 2. Press Apply 3. Wait')).toEqual([
      'open the cart',
      'press apply',
      'wait',
    ])
  })
})

describe('stepsKey', () => {
  it('is the normalised steps, and null when the report has none', () => {
    expect(
      extractFacts(report({ stepsToReproduce: '1. Open cart\n2. Press Apply' })).stepsKey,
    ).toBe('open cart\npress apply')
    expect(extractFacts(report({ stepsToReproduce: 'n/a' })).stepsKey).toBeNull()
  })

  it('carries the reporter-set duplicate link and creation time unchanged', () => {
    const f = extractFacts(report({ duplicateOfId: 'cbugolder' }))
    expect(f.duplicateOfId).toBe('cbugolder')
    expect(f.createdAt).toEqual(new Date('2026-11-20T09:00:00Z'))
  })
})

describe('evidence', () => {
  it('classifies the attachment types the upload route accepts', () => {
    expect(evidenceKind('image/png', 'shot.png')).toBe('image')
    expect(evidenceKind('video/quicktime', 'rec.mov')).toBe('video')
    expect(evidenceKind('text/plain', 'console.txt')).toBe('log')
    expect(evidenceKind('application/json', 'network.har.json')).toBe('log')
    expect(evidenceKind('application/zip', 'network.har')).toBe('log')
    expect(evidenceKind('application/pdf', 'steps.pdf')).toBe('document')
    expect(evidenceKind('text/csv', 'rows.csv')).toBe('document')
    expect(evidenceKind('application/zip', 'logs.zip')).toBe('other')
  })

  it('lists uploads and the hosted video link', () => {
    const f = extractFacts(
      report({
        videoUrl: 'https://www.loom.com/share/abc',
        attachments: [
          {
            fileId: 'cfile1',
            mime: 'text/plain',
            sizeBytes: 2048,
            name: 'console.log',
            caption: 'console',
          },
          {
            fileId: 'cfile2',
            mime: 'video/mp4',
            sizeBytes: 731004,
            name: 'repro.mp4',
            caption: null,
          },
        ],
      }),
    )
    expect(f.evidence).toEqual([
      { fileId: 'cfile1', kind: 'log', mime: 'text/plain', sizeBytes: 2048, name: 'console.log' },
      { fileId: 'cfile2', kind: 'video', mime: 'video/mp4', sizeBytes: 731004, name: 'repro.mp4' },
    ])
    expect(f.videoUrl).toBe('https://www.loom.com/share/abc')
    expect(f.missingInfo).not.toContain('evidence')
  })

  it('a video link alone is evidence', () => {
    expect(
      extractFacts(report({ videoUrl: 'https://drive.example.com/v/1' })).missingInfo,
    ).not.toContain('evidence')
  })
})

describe('links to test cases and executions', () => {
  it('links the latest execution (the loader passes them newest first)', () => {
    const f = extractFacts(
      report({
        testReports: [
          {
            id: 'ctrNew',
            testCaseId: 'ctcB',
            result: 'FAIL',
            notes: null,
            browsers: null,
            devices: null,
          },
          {
            id: 'ctrOld',
            testCaseId: 'ctcA',
            result: 'FAIL',
            notes: null,
            browsers: null,
            devices: null,
          },
        ],
      }),
    )
    expect(f.testReportId).toBe('ctrNew')
    expect(f.testCaseId).toBe('ctcB')
  })
})

describe('contentHash', () => {
  it('changes when the report or its evidence changes, not otherwise', () => {
    const base = report()
    expect(contentHashOf(base)).toBe(contentHashOf(report()))
    expect(contentHashOf(report({ actualResult: 'Different' }))).not.toBe(contentHashOf(base))
    expect(contentHashOf(report({ browser: 'Chrome 1' }))).not.toBe(contentHashOf(base))
    expect(
      contentHashOf(
        report({
          attachments: [
            { fileId: 'f', mime: 'image/png', sizeBytes: 1, name: 'x.png', caption: null },
          ],
        }),
      ),
    ).not.toBe(contentHashOf(base))
  })

  it('does not change the input', () => {
    const input = report({ actualResult: 'TypeError: x is not a function' })
    const copy = JSON.parse(JSON.stringify(input))
    extractFacts(input)
    expect(JSON.parse(JSON.stringify(input))).toEqual(copy)
  })
})
