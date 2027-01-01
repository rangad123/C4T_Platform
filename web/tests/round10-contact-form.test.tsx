/**
 * Run with `npx tsx --test tests/round10-contact-form.test.tsx`.
 *
 * The demo form after a refusal. React empties a form once its action returns,
 * so the form has to put back what the action hands back. Rendered with the
 * action's state fixed to a refusal (node has no DOM to submit in).
 */
import './css-modules-stub'
import Module from 'node:module'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const refused = {
  status: 'error',
  message: 'Check the highlighted fields.',
  errors: { lastName: 'Enter your last name' },
  values: {
    firstName: 'Asha',
    email: 'asha@example.com',
    phoneDialCode: '91',
    phoneNumber: '98765 43210',
    company: 'Acme',
    size: '11–50',
    heardAbout: 'LinkedIn',
    message: 'Our checkout, on every phone you have.',
  },
}

// The same React, with the action's state fixed to the refusal above.
const req = Module.createRequire(__filename)
req.cache[req.resolve('react')] = {
  exports: { ...React, useActionState: () => [refused, () => {}, false] },
} as never

test('a refused demo request keeps everything that was typed', async () => {
  const { ContactForm } = await import('@/components/ds/marketing/ContactForm')
  const html = renderToStaticMarkup(
    <ContactForm
      action={async (s) => s}
      success={{ title: 'Thanks', body: 'Soon' }}
      teamSizes={['1–10', '11–50']}
      heardAboutOptions={['LinkedIn', 'Other']}
      dialCodeOptions={[{ value: '91', label: '+91 · India' }]}
    />,
  )
  assert.match(html, /name="firstName" value="Asha"/)
  assert.match(html, /name="email" value="asha@example.com"/)
  assert.match(html, /name="company"[^>]*value="Acme"/)
  assert.match(html, /name="phoneNumber"[^>]*value="98765 43210"/)
  assert.match(html, /<option value="11–50" selected="">/)
  assert.match(html, /<option value="LinkedIn" selected="">/)
  assert.ok(html.includes('>Our checkout, on every phone you have.</textarea>'))
})
