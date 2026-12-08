import path from 'node:path'
import { z } from 'zod'
import { ValidationError } from './errors.js'

/**
 * The two things a tester gives when they apply: a resume and a LinkedIn
 * profile. Required at sign-up (`registerSchema`); testers who joined before
 * that add them from their profile.
 */

/** A LinkedIn profile page: https, linkedin.com or a subdomain like www./in., path /in/<name>. */
export function isLinkedInProfileUrl(value: string): boolean {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return false
  }
  return (
    url.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    !url.port &&
    /^(?:(?:www|[a-z]{2})\.)?linkedin\.com$/.test(url.hostname) &&
    /^\/in\/[^/]+\/?$/.test(url.pathname)
  )
}

export const LINKEDIN_URL_MESSAGE =
  'Enter your LinkedIn profile URL, like https://www.linkedin.com/in/your-name'

export const linkedinUrlField = z
  .string()
  .trim()
  .max(255)
  .refine(isLinkedInProfileUrl, LINKEDIN_URL_MESSAGE)

/** Sensible for a CV, and small enough to travel in the sign-up request. */
export const RESUME_MAX_BYTES = 5 * 1024 * 1024

const RESUME_TYPE_BY_EXTENSION: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
}

export const RESUME_TYPE_MESSAGE = 'Upload your resume as a PDF, DOC or DOCX file of up to 5 MB'

/** The MIME type a resume with this file name must have, or undefined when the extension is not allowed. */
export function resumeTypeFor(fileName: string): string | undefined {
  return RESUME_TYPE_BY_EXTENSION[path.extname(fileName).toLowerCase()]
}

/** First bytes of each allowed format: PDF, OLE2 (DOC), ZIP (DOCX). */
const MAGIC: Record<string, number[]> = {
  'application/pdf': [0x25, 0x50, 0x44, 0x46, 0x2d],
  'application/msword': [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1],
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': [
    0x50, 0x4b, 0x03, 0x04,
  ],
}

/** The resume as the sign-up form sends it: the file name and its bytes in base64. */
export const resumeUploadField = z.object({
  name: z.string().trim().min(1).max(255),
  data: z
    .string()
    .min(1)
    .max(Math.ceil((RESUME_MAX_BYTES * 4) / 3) + 4),
})

/**
 * Decodes and checks a resume sent with the sign-up request. The type comes
 * from the file name's extension and must match the file's own first bytes,
 * so a renamed file of another kind is refused rather than stored.
 */
export function decodeResume(input: { name: string; data: string }): {
  bytes: Buffer
  mimeType: string
} {
  const mimeType = resumeTypeFor(input.name)
  const bytes = Buffer.from(input.data, 'base64')
  const magic = mimeType ? MAGIC[mimeType] : undefined
  if (
    !mimeType ||
    !magic ||
    bytes.length === 0 ||
    bytes.length > RESUME_MAX_BYTES ||
    !magic.every((b, i) => bytes[i] === b)
  ) {
    throw new ValidationError(
      [{ field: 'resume', message: RESUME_TYPE_MESSAGE }],
      RESUME_TYPE_MESSAGE,
    )
  }
  return { bytes, mimeType }
}
