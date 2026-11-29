/**
 * Jira panel, pure part (lane P4J). No `server-only`, no Next imports: the
 * panel, the Server Action and the node:test suite all use it.
 *
 * Owner 2026-11-29: create, link and read status only. Nothing here changes a
 * triage or bug status; the hint sentence tells a person what Jira says.
 */
import { formatDate } from '@/lib/admin/format'
import { failureMessage, isIssueGone, type DecisionOutcome } from './decisions'
import type { IssueDetail } from './types'

export type JiraOp = 'export' | 'link' | 'check'

export const JIRA_KEY = /^[A-Z][A-Z0-9_]{0,19}-\d{1,9}$/

export const JIRA_NOTICES: Readonly<Record<string, string>> = {
  JIRA_EXPORT: 'Jira issue created. Its key is on every report in this issue.',
  JIRA_LINK: 'Jira issue linked.',
  JIRA_CHECK: 'Checked Jira.',
}

/** The first EXPORTED row per key, earliest report first. */
export function jiraIssues(detail: Pick<IssueDetail, 'externalIssues'>) {
  const seen = new Set<string>()
  return detail.externalIssues.filter((e) => {
    if (e.status !== 'EXPORTED' || !e.key || seen.has(e.key)) return false
    seen.add(e.key)
    return true
  })
}

/** "just now", "12 min ago", "3 h ago", "2 days ago"; null when never checked. */
export function checkedAgo(checkedAt: string | null, now = Date.now()): string | null {
  if (!checkedAt) return null
  const min = Math.max(0, Math.floor((now - new Date(checkedAt).getTime()) / 60_000))
  if (min < 1) return 'Checked just now'
  if (min < 60) return `Checked ${min} min ago`
  const h = Math.floor(min / 60)
  if (h < 48) return `Checked ${h} h ago`
  return `Checked ${Math.floor(h / 24)} days ago`
}

/** The §2.3 hint sentence, or null. It never says what to do; the person decides. */
export function jiraHintSentence(
  detail: Pick<IssueDetail, 'externalIssues' | 'jira'>,
): string | null {
  const first = jiraIssues(detail)[0]
  if (!first || !detail.jira.hint) return null
  if (detail.jira.hint === 'jiraDone') {
    const on = first.remoteResolvedAt ? ` on ${formatDate(first.remoteResolvedAt)}` : ''
    return `Jira marks ${first.key} ${first.remoteStatus ?? 'Done'}${on}.`
  }
  return `Jira shows ${first.key} open again.`
}

type Form = Pick<FormData, 'get'>

function text(form: Form, key: string): string {
  const v = form.get(key)
  return typeof v === 'string' ? v.trim() : ''
}

/**
 * One Jira form minus Next: read, post, classify. The Server Action passes
 * `actionFetch`; tests pass a fake.
 */
export async function runJira(
  form: Form,
  issueId: string,
  post: (path: string, body?: { key: string }) => Promise<unknown>,
): Promise<DecisionOutcome> {
  const op = text(form, 'op') as JiraOp
  const base = `bug-tracker/triage-issues/${encodeURIComponent(issueId)}`
  let body: { key: string } | undefined
  if (op === 'link') {
    const key = text(form, 'key').toUpperCase()
    if (!JIRA_KEY.test(key)) return { kind: 'failed', message: 'Enter a Jira key such as ABC-123.' }
    body = { key }
  } else if (op !== 'export' && op !== 'check') {
    return { kind: 'failed', message: 'That Jira action is not available here.' }
  }
  try {
    await post(`${base}/${op}`, body)
  } catch (error) {
    if (isIssueGone(error)) return { kind: 'gone' }
    return { kind: 'failed', message: failureMessage(error) }
  }
  return { kind: 'saved', action: `JIRA_${op.toUpperCase()}` }
}
