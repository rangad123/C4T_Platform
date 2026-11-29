/**
 * Run with `npx tsx --test tests/triage-crossproject.test.tsx`.
 * "Seen in other projects": named rows in words, the anonymised sentence with its mark, hidden when empty.
 */
import './css-modules-stub'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  SeenElsewhereView as SeenElsewhere,
  platformSentence,
} from '@/components/triage/crossproject/SeenElsewhere'
import type { SeenElsewhere as Data } from '@/lib/triage/types'

const row = {
  issueId: 'iss2',
  reference: 'TRI-2026-00002',
  title: 'Cart total wrong',
  status: 'CONFIRMED',
  projectId: 'p2',
  projectTitle: 'Mobile app',
  signals: ['errorSignature', 'endpoint'],
} as Data['sameOrganisation'][number]

test('named rows link into the portal and say which signal matched in words', () => {
  const html = renderToStaticMarkup(
    <SeenElsewhere
      elsewhere={{ sameOrganisation: [row], platformWide: null }}
      basePath="/app/customer/triage"
    />,
  )
  assert.match(html, /Seen in other projects/)
  assert.match(html, /href="\/app\/customer\/triage\/iss2"/)
  assert.match(html, /TRI-2026-00002 · Cart total wrong/)
  assert.match(html, /Mobile app · same error, same endpoint/)
  assert.doesNotMatch(html, /Anonymised/)
})

test('the anonymised block is one sentence with the platform-only mark', () => {
  const data: Data = {
    sameOrganisation: [],
    platformWide: {
      organisations: '3-9',
      outcomes: { decided: '5-9', notABugPercent: 20, medianDaysToFix: 6, commonPriority: 'P1' },
    },
  }
  const html = renderToStaticMarkup(<SeenElsewhere elsewhere={data} basePath="/app/admin/triage" />)
  assert.match(html, /Anonymised, platform only/)
  assert.equal(
    platformSentence(data.platformWide!),
    `This error also appears in 3–9 other organisations. Elsewhere, 20 % were not a bug; fixes took a median of 6 days; the most common priority was P1 high.`,
  )
  assert.equal(
    platformSentence({ organisations: '10+', outcomes: null }),
    'This error also appears in 10 or more other organisations.',
  )
})

test('hidden when both tiers are empty', () => {
  assert.equal(
    renderToStaticMarkup(
      <SeenElsewhere
        elsewhere={{ sameOrganisation: [], platformWide: null }}
        basePath="/app/admin/triage"
      />,
    ),
    '',
  )
})
