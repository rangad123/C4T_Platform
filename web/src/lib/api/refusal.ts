import { ApiError, type ValidationDetail } from './types'

/**
 * The API's own sentence for a refusal a person can act on (a 4xx other than
 * 401), or null for anything else (a fault, a down API, an ended session),
 * which the caller words itself.
 *
 * A 422's message is only "Validation failed"; the field and its rule are in
 * `details`, so the first of those is what is shown ("password: Include a
 * symbol").
 */
export function refusalSentence(error: unknown): string | null {
  if (!(error instanceof ApiError) || error.status < 400 || error.status >= 500) return null
  if (error.status === 401) return null
  const first = Array.isArray(error.details)
    ? (error.details[0] as Partial<ValidationDetail> | undefined)
    : undefined
  const sentence = first?.message
    ? first.field && first.field !== '(root)'
      ? `${first.field}: ${first.message}`
      : first.message
    : error.message
  return sentence.slice(0, 300)
}
