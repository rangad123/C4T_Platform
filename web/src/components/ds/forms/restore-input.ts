/**
 * Puts what the reader submitted back into a form React has just reset.
 *
 * React resets a form once its action finishes, success or not. After a
 * refusal that throws away a long report the reader now has to retype, so
 * `TrackedForm` (with `keepInputOnRefusal`) calls this with the submitted
 * `FormData` right after the reset.
 *
 * Skipped on purpose: hidden inputs (the reset leaves them alone, and they
 * carry values the page or another component owns, like uploaded file ids),
 * file pickers (a browser never lets a page set one), buttons, and disabled
 * controls (they were not submitted). A `<select multiple>` is not handled;
 * no form here has one.
 */

/** The parts of an input, select or textarea this needs. */
export interface RestorableControl {
  name: string
  type: string
  value: string
  checked?: boolean
  disabled: boolean
}

const NOT_RESTORED = new Set(['hidden', 'file', 'submit', 'button', 'reset', 'image'])

export function restoreSubmitted(controls: Iterable<RestorableControl>, data: FormData): void {
  /** How many text values of each name have been used, for names that repeat. */
  const used = new Map<string, number>()
  for (const control of controls) {
    if (!control.name || control.disabled || NOT_RESTORED.has(control.type)) continue
    const sent = data.getAll(control.name).filter((v): v is string => typeof v === 'string')
    if (control.type === 'checkbox' || control.type === 'radio') {
      control.checked = sent.includes(control.value)
      continue
    }
    const index = used.get(control.name) ?? 0
    used.set(control.name, index + 1)
    control.value = sent[index] ?? ''
  }
}
