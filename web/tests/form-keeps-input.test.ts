/**
 * Run with `npx tsx --test tests/form-keeps-input.test.ts`.
 *
 * A refused form keeps what the reader entered. React resets a form after its
 * action, so `TrackedForm` puts the submitted values back; this pins what is
 * put back and what is left alone.
 */
import './css-modules-stub'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { restoreSubmitted, type RestorableControl } from '@/components/ds/forms/restore-input'
import { CustomFieldInput } from '@/components/tester/CustomFieldInput'

/** A control as React's reset leaves it: back to empty. */
const control = (name: string, type: string, value = ''): RestorableControl => ({
  name,
  type,
  value,
  checked: false,
  disabled: false,
})

test('the submitted text, choices and ticks come back after the reset', () => {
  const title = control('title', 'text')
  const steps = control('stepsToReproduce', 'textarea')
  const severity = control('severity', 'select-one', 'MEDIUM')
  const web = control('custom:f1', 'checkbox', 'Web')
  const android = control('custom:f1', 'checkbox', 'Android')
  const yes = control('custom:f2', 'radio', 'Yes')
  const no = control('custom:f2', 'radio', 'No')

  const data = new FormData()
  data.set('title', 'Checkout button dead')
  data.set('stepsToReproduce', '1. Open the cart\n2. Press pay')
  data.set('severity', 'HIGH')
  data.append('custom:f1', 'Android')
  data.set('custom:f2', 'No')

  restoreSubmitted([title, steps, severity, web, android, yes, no], data)

  assert.equal(title.value, 'Checkout button dead')
  assert.equal(steps.value, '1. Open the cart\n2. Press pay')
  assert.equal(severity.value, 'HIGH')
  assert.deepEqual(
    [web.checked, android.checked, yes.checked, no.checked],
    [false, true, false, true],
  )
})

test('hidden values, file pickers and disabled controls are left as they are', () => {
  const upload = control('attachmentFileIds', 'hidden', 'f1')
  const picker = control('file', 'file')
  const locked = { ...control('note', 'text', 'kept'), disabled: true }

  restoreSubmitted([upload, picker, locked], new FormData())

  assert.equal(upload.value, 'f1')
  assert.equal(picker.value, '')
  assert.equal(locked.value, 'kept')
})

test('only a required tick-box question is marked for the "tick at least one" check', () => {
  const html = (isRequired: boolean, type: string) =>
    renderToStaticMarkup(
      createElement(CustomFieldInput, {
        field: {
          id: 'f1',
          name: 'Platforms tested',
          type,
          options: ['Web', 'Android'],
          isRequired,
        },
      }),
    )
  assert.equal(html(true, 'CHECKBOX').match(/data-required-choice/g)?.length, 2)
  assert.doesNotMatch(html(false, 'CHECKBOX'), /data-required-choice/)
  assert.doesNotMatch(html(true, 'RADIO'), /data-required-choice/)
})
