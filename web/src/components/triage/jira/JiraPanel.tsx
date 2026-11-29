/**
 * The Jira panel in the issue aside (lane P4J, PHASE_4_DESIGN §2.5). Server
 * Component with plain `<form action={jiraAction}>`; the link form opens the
 * URL-driven modal (`?edit=jira-link`). Errors come back as
 * `?panel=jira&error=…` and show here only, as text.
 *
 * It never offers a status change: the hint says what Jira shows, and the
 * existing status controls stay the person's choice.
 */
import { useId, type ReactNode } from 'react'
import { Panel } from '@/components/admin/Panel'
import { Modal } from '@/components/admin/Modal'
import { Button } from '@/components/ds/core/Button'
import { SubmitButton } from '@/components/ds/core/SubmitButton'
import { Field } from '@/components/ds/forms/Field'
import { Input } from '@/components/ds/forms/Input'
import { safeHttpUrl } from '@/lib/safe-url'
import { clip, type DecisionContext } from '@/lib/triage/decisions'
import {
  JIRA_NOTICES,
  checkedAgo,
  jiraHintSentence,
  jiraIssues,
  type JiraOp,
} from '@/lib/triage/jira'
import { jiraAction } from '@/lib/triage/jira-actions'
import styles from '@/components/triage/decisions/decisions.module.css'
import own from './jira.module.css'

const EDIT_LINK = 'jira-link'

function JiraForm({
  ctx,
  op,
  edit,
  children,
}: {
  ctx: DecisionContext
  op: JiraOp
  edit?: string
  children: ReactNode
}) {
  return (
    <form action={jiraAction} className={styles.form}>
      <input type="hidden" name="issueId" value={ctx.detail.issue.id} />
      <input type="hidden" name="projectId" value={ctx.detail.issue.projectId} />
      <input type="hidden" name="op" value={op} />
      {edit ? <input type="hidden" name="edit" value={edit} /> : null}
      {children}
    </form>
  )
}

export function JiraPanel({ ctx, now }: { ctx: DecisionContext; now?: number }) {
  const at = now ?? new Date().getTime()
  const { detail } = ctx
  const { jira, can } = detail
  const keyFieldId = useId()
  const error =
    ctx.error && ctx.panel === 'jira' ? (
      <p role="alert" className={styles.error}>
        {clip(ctx.error)}
      </p>
    ) : null
  const notice =
    ctx.notice && JIRA_NOTICES[ctx.notice] ? (
      <p className={styles.muted}>{JIRA_NOTICES[ctx.notice]}</p>
    ) : null

  if (!jira.connected) {
    if (!can.manage && !error) return null
    return (
      <Panel title="Jira">
        <div className={styles.panel} data-panel="jira">
          {error}
          {can.manage ? (
            <p className={styles.muted}>
              Connect Jira in organisation settings. An organisation owner or an admin can do it.
            </p>
          ) : null}
        </div>
      </Panel>
    )
  }

  const issues = jiraIssues(detail)
  const hint = jiraHintSentence(detail)
  const issueHref = `${ctx.basePath}/${encodeURIComponent(detail.issue.id)}`
  const merged = detail.issue.status === 'MERGED'
  const linking = jira.canExport && ctx.edit === EDIT_LINK

  return (
    <Panel title="Jira">
      <div className={styles.panel} data-panel="jira">
        {linking ? null : error}
        {notice}
        {issues.length === 0 ? <p className={styles.muted}>Not in Jira yet.</p> : null}
        {issues.map((e) => {
          const href = e.url ? safeHttpUrl(e.url) : null
          const ago = checkedAgo(e.checkedAt, at)
          return (
            <div key={e.key} className={styles.panel}>
              <p className={styles.muted}>
                {href ? (
                  <a className={own.link} href={href} target="_blank" rel="noopener noreferrer">
                    {e.key}
                  </a>
                ) : (
                  e.key
                )}
                {e.remoteStatus ? ` · ${e.remoteStatus}` : ''}
                {ago ? ` · ${ago}` : ''}
              </p>
              {e.checkError ? <p className={styles.muted}>Last check: {e.checkError}</p> : null}
            </div>
          )
        })}
        {hint ? <p className={styles.muted}>{hint}</p> : null}
        <div className={styles.row}>
          {issues.length > 0 ? (
            <JiraForm ctx={ctx} op="check">
              <SubmitButton size="sm" variant="secondary" iconLeft="refresh-cw">
                Check Jira now
              </SubmitButton>
            </JiraForm>
          ) : null}
          {jira.canExport && !merged && issues.length === 0 ? (
            <JiraForm ctx={ctx} op="export">
              <SubmitButton size="sm" variant="secondary" iconLeft="plus">
                Create Jira issue
              </SubmitButton>
            </JiraForm>
          ) : null}
          {jira.canExport && !merged ? (
            <Button
              href={`${issueHref}?edit=${EDIT_LINK}`}
              variant="ghost"
              size="sm"
              iconLeft="link-2"
            >
              Link existing issue
            </Button>
          ) : null}
        </div>
        {linking ? (
          <Modal open closedHref={issueHref} title="Link an existing Jira issue">
            <JiraForm ctx={ctx} op="link" edit={EDIT_LINK}>
              {error}
              <Field
                label="Jira key"
                hint="For example ABC-123. It must be in this connection's project."
                required
                htmlFor={keyFieldId}
              >
                <Input id={keyFieldId} name="key" maxLength={30} autoComplete="off" />
              </Field>
              <SubmitButton size="sm">Link issue</SubmitButton>
            </JiraForm>
          </Modal>
        ) : null}
      </div>
    </Panel>
  )
}
