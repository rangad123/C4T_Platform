'use client'

import { Input } from '@/components/ds/forms/Input'

/** The API's resume limit; a bigger file is stopped here, before the upload. */
const MAX_BYTES = 5 * 1024 * 1024

/**
 * The resume picker on the tester sign-up form. A client leaf only so an
 * oversized file is refused in the browser, with a plain sentence, instead of
 * being sent and failing the whole form.
 */
export function ResumeInput() {
  return (
    <Input
      id="resume"
      name="resume"
      type="file"
      required
      accept=".pdf,.doc,.docx,application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
      onChange={(event) => {
        const file = event.currentTarget.files?.[0]
        event.currentTarget.setCustomValidity(
          file && file.size > MAX_BYTES ? 'Choose a file of up to 5 MB.' : '',
        )
      }}
    />
  )
}
