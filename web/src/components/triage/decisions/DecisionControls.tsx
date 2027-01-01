/**
 * Decision controls (lane P3X). Server Components with plain
 * `<form action={decide}>`; forms that need text open the URL-driven `Modal`
 * (`?edit=<key>`). Each control:
 *  - renders only when `controlsFor(ctx.detail)` allows it (the API re-checks);
 *  - posts `issueId`, `projectId`, `panel` and `edit` hidden fields, so a
 *    failure comes back as `?panel=<panel>&error=…` (and its modal stays open);
 *  - shows `ctx.error` only inside its own panel, as text.
 */
import { useId, type ReactNode } from 'react'
import { Modal } from '@/components/admin/Modal'
import { Notice } from '@/components/admin/Notice'
import { Button } from '@/components/ds/core/Button'
import { SubmitButton } from '@/components/ds/core/SubmitButton'
import { Checkbox } from '@/components/ds/forms/Checkbox'
import { Field } from '@/components/ds/forms/Field'
import { Input } from '@/components/ds/forms/Input'
import { Select } from '@/components/ds/forms/Select'
import { Textarea } from '@/components/ds/forms/Textarea'
import { decide } from '@/lib/triage/decision-actions'
import {
  DECISION_NOTICES,
  clip,
  controlsFor,
  nextAction,
  panelShown,
  type DecisionContext,
  type PickerRow,
} from '@/lib/triage/decisions'
import { statusLine } from '@/components/triage/detail/text'
import { PRIORITY_LABELS, SEVERITY_LABELS } from '@/lib/triage/labels'
import styles from './decisions.module.css'

const SEVERITY_OPTIONS = Object.entries(SEVERITY_LABELS).map(([value, l]) => ({
  value,
  label: l.label,
}))
const PRIORITY_OPTIONS = Object.entries(PRIORITY_LABELS).map(([value, l]) => ({
  value,
  label: l.label,
}))

// ─── Shared bits ─────────────────────────────────────────────────────────────

function issueHref(ctx: DecisionContext, edit?: string): string {
  const base = `${ctx.basePath}/${encodeURIComponent(ctx.detail.issue.id)}`
  return edit ? `${base}?edit=${encodeURIComponent(edit)}` : base
}

/** The API's sentence (or our own), shown only in the panel that raised it. */
function PanelError({ ctx, panel }: { ctx: DecisionContext; panel: string }) {
  if (!ctx.error || ctx.panel !== panel) return null
  return (
    <p role="alert" className={styles.error}>
      {clip(ctx.error)}
    </p>
  )
}

/** One decision form: the hidden routing fields plus its own inputs. */
function DecisionForm({
  ctx,
  action,
  panel,
  edit = '',
  children,
}: {
  ctx: DecisionContext
  action: string
  panel: string
  edit?: string
  children: ReactNode
}) {
  return (
    <form action={decide} className={styles.form}>
      <input type="hidden" name="issueId" value={ctx.detail.issue.id} />
      <input type="hidden" name="projectId" value={ctx.detail.issue.projectId} />
      <input type="hidden" name="action" value={action} />
      <input type="hidden" name="panel" value={panel} />
      {edit ? <input type="hidden" name="edit" value={edit} /> : null}
      {children}
    </form>
  )
}

/** A button that opens `?edit=<key>`, and the modal it opens. */
function ModalControl({
  ctx,
  editKey,
  label,
  title,
  icon,
  variant = 'secondary',
  children,
}: {
  ctx: DecisionContext
  editKey: string
  label: string
  title: string
  icon?: string
  variant?: 'primary' | 'secondary' | 'ghost'
  children: ReactNode
}) {
  return (
    <>
      <Button href={issueHref(ctx, editKey)} variant={variant} size="sm" iconLeft={icon}>
        {label}
      </Button>
      {/* Mounted only while open: a closed modal's form is not on the page at all. */}
      {ctx.edit === editKey ? (
        <Modal open closedHref={issueHref(ctx)} title={title}>
          {children}
        </Modal>
      ) : null}
    </>
  )
}

/** A Field whose label points at its control (axe: label / select-name). */
function IdField({
  label,
  hint,
  required,
  children,
}: {
  label: string
  hint?: string
  required?: boolean
  children: (id: string) => ReactNode
}) {
  const id = useId()
  return (
    <Field label={label} hint={hint} required={required} htmlFor={id}>
      {children(id)}
    </Field>
  )
}

function NoteField({ label, required }: { label: string; required?: boolean }) {
  return (
    <IdField label={label} required={required}>
      {(id) => <Textarea id={id} name="note" rows={3} maxLength={2000} />}
    </IdField>
  )
}

// ─── Next-action bar (top of the page) ───────────────────────────────────────

type Variant = 'primary' | 'secondary' | 'ghost'
const MORE_KEYS = ['link', 'merge', 'edit']

/**
 * Where the issue stands, the one primary decision for its state
 * (`nextAction`), the other legal status moves beside it, and the rare
 * platform actions under "More actions". Every control keeps its own rules.
 */
export function NextActions({ ctx }: { ctx: DecisionContext }) {
  const { detail } = ctx
  const { issue } = detail
  if (issue.status === 'MERGED') {
    return (
      <div className={styles.bar} data-panel="status">
        <p className={styles.text}>
          This issue was merged into another one.{' '}
          {issue.mergedIntoId ? (
            <a
              className={styles.link}
              href={`${ctx.basePath}/${encodeURIComponent(issue.mergedIntoId)}`}
            >
              Open that issue
            </a>
          ) : null}
        </p>
      </div>
    )
  }
  const c = controlsFor(detail)
  const next = nextAction(detail)
  const v = (k: string, fallback: Variant = 'secondary'): Variant =>
    next === k ? 'primary' : fallback
  const panel = 'status'
  const askFirst = c.has('REQUEST_INFO') && issue.status === 'NEW' && detail.plan.missing.length > 0
  const more = c.has('LINK_REPORT') || c.has('MERGE_ISSUE') || c.has('EDIT')
  const moreOpen = MORE_KEYS.includes(ctx.edit ?? '') || MORE_KEYS.includes(ctx.panel ?? '')
  return (
    <div className={styles.bar} data-panel={panel}>
      <p className={styles.text}>{statusLine(detail)}</p>
      <PanelError ctx={ctx} panel={panel} />
      <div className={styles.row}>
        {c.has('CONFIRM') ? (
          <ModalControl
            ctx={ctx}
            editKey="confirm"
            label="Confirm issue"
            title="Confirm issue"
            icon="check-check"
            variant={v('CONFIRM')}
          >
            <DecisionForm ctx={ctx} action="CONFIRM" panel="confirm" edit="confirm">
              <PanelError ctx={ctx} panel="confirm" />
              <NoteField label="Note (optional)" />
              <SubmitButton size="sm">Confirm issue</SubmitButton>
            </DecisionForm>
          </ModalControl>
        ) : null}
        {c.has('MARK_FIXED') ? (
          <DecisionForm ctx={ctx} action="MARK_FIXED" panel={panel}>
            <SubmitButton size="sm" variant={v('MARK_FIXED')} iconLeft="check-check">
              Mark fixed
            </SubmitButton>
          </DecisionForm>
        ) : null}
        {c.has('SEND_RETEST') ? (
          <DecisionForm ctx={ctx} action="SEND_RETEST" panel={panel}>
            <SubmitButton size="sm" variant={v('SEND_RETEST')} iconLeft="repeat">
              Send for retesting
            </SubmitButton>
          </DecisionForm>
        ) : null}
        {askFirst ? (
          // The modal itself lives in "What to do next", beside Missing information.
          <Button
            href={issueHref(ctx, 'request-info')}
            variant="secondary"
            size="sm"
            iconLeft="message-square"
          >
            Request information
          </Button>
        ) : null}
        {c.has('REOPEN') ? (
          <ModalControl ctx={ctx} editKey="reopen" label="Reopen issue" title="Reopen issue">
            <DecisionForm ctx={ctx} action="REOPEN" panel="reopen" edit="reopen">
              <PanelError ctx={ctx} panel="reopen" />
              <NoteField label="What is still wrong? (optional)" />
              <SubmitButton size="sm">Reopen issue</SubmitButton>
            </DecisionForm>
          </ModalControl>
        ) : null}
        {c.has('NOT_A_BUG') ? (
          <ModalControl
            ctx={ctx}
            editKey="not-a-bug"
            label="Mark not a bug"
            title="Mark not a bug"
            variant="ghost"
          >
            <DecisionForm ctx={ctx} action="NOT_A_BUG" panel="not-a-bug" edit="not-a-bug">
              <PanelError ctx={ctx} panel="not-a-bug" />
              <p className={styles.muted}>Each report moves to Rejected with this reason.</p>
              <NoteField label="Reason" required />
              <SubmitButton size="sm">Mark not a bug</SubmitButton>
            </DecisionForm>
          </ModalControl>
        ) : null}
      </div>
      {c.has('MARK_FIXED') ? (
        <p className={styles.muted}>
          Mark fixed moves the confirmed reports to Fixed and asks their reporters to verify the
          fix.
        </p>
      ) : null}
      {c.has('SEND_RETEST') ? (
        <p className={styles.muted}>Testers on the related test cases are asked to re-run them.</p>
      ) : null}
      {more ? (
        // Forced open while one of its modals or errors is showing: a closed <details> hides its dialog.
        <details className={styles.more} open={moreOpen || undefined}>
          <summary>More actions</summary>
          <div className={styles.row}>
            <LinkReportControl ctx={ctx} />
            <MergeIssueControl ctx={ctx} />
            <EditIssueControl ctx={ctx} />
          </div>
        </details>
      ) : null}
    </div>
  )
}

// ─── Severity and priority (section 2) ───────────────────────────────────────

/** The PM's override of the recommended severity or priority, closed until asked for. */
function OverrideControl({
  ctx,
  control,
  action,
  field,
  label,
  options,
  current,
}: {
  ctx: DecisionContext
  control: 'SET_SEVERITY' | 'SET_PRIORITY'
  action: string
  field: string
  label: string
  options: { value: string; label: string }[]
  current: string
}) {
  if (!controlsFor(ctx.detail).has(control)) return null
  const panel = field
  return (
    // Open while its error is showing: a closed <details> would hide it.
    <details className={styles.more} data-panel={panel} open={ctx.panel === panel || undefined}>
      <summary>Change {label.toLowerCase()}</summary>
      <PanelError ctx={ctx} panel={panel} />
      <DecisionForm ctx={ctx} action={action} panel={panel}>
        <IdField label={label}>
          {(id) => <Select id={id} name={field} options={options} defaultValue={current} />}
        </IdField>
        <SubmitButton size="sm" variant="secondary">
          Save {label.toLowerCase()}
        </SubmitButton>
      </DecisionForm>
    </details>
  )
}

export function SeverityControl({ ctx }: { ctx: DecisionContext }) {
  return (
    <OverrideControl
      ctx={ctx}
      control="SET_SEVERITY"
      action="SET_SEVERITY"
      field="severity"
      label="Severity"
      options={SEVERITY_OPTIONS}
      current={ctx.detail.assessment.effective.severity}
    />
  )
}

export function PriorityControl({ ctx }: { ctx: DecisionContext }) {
  return (
    <OverrideControl
      ctx={ctx}
      control="SET_PRIORITY"
      action="SET_PRIORITY"
      field="priority"
      label="Priority"
      options={PRIORITY_OPTIONS}
      current={ctx.detail.assessment.effective.priority}
    />
  )
}

// ─── Assign (aside) ──────────────────────────────────────────────────────────

export function AssignControl({ ctx }: { ctx: DecisionContext }) {
  if (!controlsFor(ctx.detail).has('ASSIGN')) return null
  const panel = 'assign'
  const options = [
    { value: '', label: 'Unassigned' },
    ...(ctx.assignees ?? []).map((a) => ({
      value: a.id,
      label: a.kind === 'you' ? `${a.name} (you)` : a.name,
    })),
  ]
  return (
    <div className={styles.panel} data-panel={panel}>
      <PanelError ctx={ctx} panel={panel} />
      <DecisionForm ctx={ctx} action="ASSIGN" panel={panel}>
        <IdField
          label="Assigned to"
          hint="Assigning a confirmed issue starts the work (In progress)."
        >
          {(id) => (
            <Select
              id={id}
              name="assigneeId"
              options={options}
              defaultValue={ctx.detail.issue.assignee?.id ?? ''}
            />
          )}
        </IdField>
        <SubmitButton size="sm" variant="secondary" iconLeft="user-check">
          Assign
        </SubmitButton>
      </DecisionForm>
    </div>
  )
}

// ─── Final approval and closure (the foot of the page) ──────────────────────

/** Who gave the final triage approval, from the decision that did. */
function approvedLine(ctx: DecisionContext): string | null {
  const d = ctx.detail.decisions
    .filter((x) => x.action === 'CONFIRM')
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]
  if (!d || ctx.detail.issue.status === 'NEW' || ctx.detail.issue.status === 'NEEDS_INFO')
    return null
  return `Final triage approval given${d.actor ? ` by ${d.actor.name}` : ''}.`
}

/** What closing the bug does in each status the API allows it from. */
const CLOSURE = {
  NOT_A_BUG: {
    title: 'Close as not a bug',
    help: 'Each report moves to Rejected with this reason.',
    label: 'Reason',
  },
  VERIFY: {
    title: 'Close as fixed',
    help: 'The fix is verified. Each report moves to Verified.',
    label: 'Note (optional)',
  },
} as const

/**
 * The two decisions that end triage: "Final Triage Approval" (the AI's analysis is accepted; the
 * bug can be fixed) and "Bug Closure" (the bug is done: not a bug, or fixed and verified).
 */
export function TriageActions({ ctx }: { ctx: DecisionContext }) {
  const c = controlsFor(ctx.detail)
  const closure = c.has('VERIFY') ? 'VERIFY' : c.has('NOT_A_BUG') ? 'NOT_A_BUG' : null
  const approved = approvedLine(ctx)
  if (!c.has('CONFIRM') && !closure && !approved) return null
  const panel = 'status'
  return (
    <div className={styles.bar} data-panel={panel}>
      {approved ? <p className={styles.text}>{approved}</p> : null}
      <PanelError ctx={ctx} panel={panel} />
      <div className={styles.row}>
        {c.has('CONFIRM') ? (
          <DecisionForm ctx={ctx} action="CONFIRM" panel={panel}>
            <SubmitButton size="sm" iconLeft="check-check">
              Final Triage Approval
            </SubmitButton>
          </DecisionForm>
        ) : null}
        {closure ? (
          <ModalControl
            ctx={ctx}
            editKey="close"
            label="Bug Closure"
            title={CLOSURE[closure].title}
            variant="secondary"
          >
            <DecisionForm ctx={ctx} action={closure} panel="close" edit="close">
              <PanelError ctx={ctx} panel="close" />
              <p className={styles.muted}>{CLOSURE[closure].help}</p>
              <NoteField label={CLOSURE[closure].label} required={closure === 'NOT_A_BUG'} />
              <SubmitButton size="sm">{CLOSURE[closure].title}</SubmitButton>
            </DecisionForm>
          </ModalControl>
        ) : null}
      </div>
    </div>
  )
}

// ─── Reports (section 4) ─────────────────────────────────────────────────────

/** Separate a wrongly grouped report into its own issue; hidden on the last report. */
export function ReportControls({ ctx, bugId }: { ctx: DecisionContext; bugId: string }) {
  if (!controlsFor(ctx.detail).has('SEPARATE_REPORT') || ctx.detail.reports.length < 2) return null
  const report = ctx.detail.reports.find((r) => r.bugId === bugId)
  if (!report) return null
  const key = `separate-${bugId}`
  return (
    <div className={styles.panel} data-panel={key}>
      <ModalControl
        ctx={ctx}
        editKey={key}
        label="Separate"
        title={`Separate ${report.reference}`}
        variant="ghost"
      >
        <DecisionForm ctx={ctx} action="SEPARATE_REPORT" panel={key} edit={key}>
          <input type="hidden" name="bugId" value={bugId} />
          <PanelError ctx={ctx} panel={key} />
          <p className={styles.muted}>The report moves to a new issue of its own.</p>
          <NoteField label="Why does it not belong here?" required />
          <SubmitButton size="sm">Separate report</SubmitButton>
        </DecisionForm>
      </ModalControl>
    </div>
  )
}

// ─── Link and merge (section 5) ──────────────────────────────────────────────

/** A GET search inside the modal: the page re-renders with `?edit=<key>&find=`. */
function FindForm({
  ctx,
  editKey,
  label,
}: {
  ctx: DecisionContext
  editKey: string
  label: string
}) {
  return (
    <form method="get" action={issueHref(ctx)} className={styles.form}>
      <input type="hidden" name="edit" value={editKey} />
      <IdField label={label}>
        {(id) => <Input id={id} name="find" defaultValue={ctx.find ?? ''} maxLength={200} />}
      </IdField>
      <Button type="submit" size="sm" variant="secondary" iconLeft="search">
        Search
      </Button>
    </form>
  )
}

function Picks({ name, rows }: { name: string; rows: PickerRow[] }) {
  return (
    <fieldset className={styles.picks}>
      <legend className={styles.muted}>Pick one</legend>
      {rows.map((r) => (
        <label key={r.id} className={styles.pick}>
          <input type="radio" name={name} value={r.id} />
          <span>
            <span className={styles.ref}>{r.reference}</span> {r.title}
          </span>
        </label>
      ))}
    </fieldset>
  )
}

/** Link another report of this project to this issue, optionally as a duplicate. */
export function LinkReportControl({ ctx }: { ctx: DecisionContext }) {
  if (!controlsFor(ctx.detail).has('LINK_REPORT')) return null
  const key = 'link'
  const members = new Set(ctx.detail.reports.map((r) => r.bugId))
  const rows = (ctx.linkCandidates ?? []).filter((r) => !members.has(r.id))
  return (
    <div className={styles.panel} data-panel={key}>
      <ModalControl
        ctx={ctx}
        editKey={key}
        label="Link a report"
        title="Link a report to this issue"
        icon="link-2"
      >
        <PanelError ctx={ctx} panel={key} />
        <FindForm ctx={ctx} editKey={key} label="Find a report by reference or title" />
        {ctx.find && rows.length === 0 ? (
          <p className={styles.muted}>No other reports match.</p>
        ) : null}
        {rows.length ? (
          <DecisionForm ctx={ctx} action="LINK_REPORT" panel={key} edit={key}>
            <Picks name="bugId" rows={rows} />
            <Checkbox
              name="markDuplicate"
              label="Link and mark duplicate"
              description="That report moves to Duplicate."
            />
            <SubmitButton size="sm">Link report</SubmitButton>
          </DecisionForm>
        ) : null}
      </ModalControl>
    </div>
  )
}

/** Mark the whole issue a duplicate of another one: its reports move there. */
export function MergeIssueControl({ ctx }: { ctx: DecisionContext }) {
  if (!controlsFor(ctx.detail).has('MERGE_ISSUE')) return null
  const key = 'merge'
  const rows = (ctx.mergeCandidates ?? []).filter((r) => r.id !== ctx.detail.issue.id)
  return (
    <div className={styles.panel} data-panel={key}>
      <ModalControl
        ctx={ctx}
        editKey={key}
        label="Mark as duplicate"
        title="Mark this issue as a duplicate"
      >
        <PanelError ctx={ctx} panel={key} />
        <FindForm ctx={ctx} editKey={key} label="Find the issue it duplicates" />
        {ctx.find && rows.length === 0 ? (
          <p className={styles.muted}>No other issues match.</p>
        ) : null}
        {rows.length ? (
          <DecisionForm ctx={ctx} action="MERGE_ISSUE" panel={key} edit={key}>
            <Picks name="intoIssueId" rows={rows} />
            <p className={styles.muted}>Its reports move to the issue you pick.</p>
            <NoteField label="Note (optional)" />
            <SubmitButton size="sm">Mark as duplicate</SubmitButton>
          </DecisionForm>
        ) : null}
      </ModalControl>
    </div>
  )
}

// ─── Request information (section 9) ────────────────────────────────────────

export function RequestInfoControl({ ctx }: { ctx: DecisionContext }) {
  if (!controlsFor(ctx.detail).has('REQUEST_INFO')) return null
  const key = 'request-info'
  return (
    <div className={styles.panel} data-panel={key}>
      <ModalControl
        ctx={ctx}
        editKey={key}
        label="Request information"
        title="Request more information"
        icon="message-square"
      >
        <DecisionForm ctx={ctx} action="REQUEST_INFO" panel={key} edit={key}>
          <PanelError ctx={ctx} panel={key} />
          <p className={styles.muted}>Reporters see this message as a comment on their report.</p>
          <NoteField label="What do you need?" required />
          <fieldset className={styles.picks}>
            <legend className={styles.muted}>Ask on</legend>
            {ctx.detail.reports.map((r) => (
              <Checkbox
                key={r.bugId}
                name="bugIds"
                value={r.bugId}
                defaultChecked
                label={`${r.reference} ${r.title}`}
              />
            ))}
          </fieldset>
          <SubmitButton size="sm">Send request</SubmitButton>
        </DecisionForm>
      </ModalControl>
    </div>
  )
}

// ─── Edit text (aside) ───────────────────────────────────────────────────────

export function EditIssueControl({ ctx }: { ctx: DecisionContext }) {
  if (!controlsFor(ctx.detail).has('EDIT')) return null
  const key = 'edit'
  const { issue } = ctx.detail
  return (
    <div className={styles.panel} data-panel={key}>
      <ModalControl ctx={ctx} editKey={key} label="Edit issue" title="Edit issue" variant="ghost">
        <DecisionForm ctx={ctx} action="EDIT" panel={key} edit={key}>
          <PanelError ctx={ctx} panel={key} />
          <IdField label="Title" required>
            {(id) => <Input id={id} name="title" defaultValue={issue.title} maxLength={300} />}
          </IdField>
          <IdField label="What is happening" hint="Leave it empty to show the suggestion instead.">
            {(id) => (
              <Textarea
                id={id}
                name="summary"
                rows={4}
                maxLength={8000}
                defaultValue={issue.summary ?? ''}
              />
            )}
          </IdField>
          <IdField label="Likely cause" hint="Leave it empty to show the suggestion instead.">
            {(id) => (
              <Textarea
                id={id}
                name="rootCause"
                rows={4}
                maxLength={8000}
                defaultValue={issue.rootCause ?? ''}
              />
            )}
          </IdField>
          <SubmitButton size="sm">Save</SubmitButton>
        </DecisionForm>
      </ModalControl>
    </div>
  )
}

// ─── Result line (top of the page) ───────────────────────────────────────────

const NOTICE_COPY = Object.fromEntries(
  Object.entries(DECISION_NOTICES).map(([code, message]) => [
    code,
    { tone: 'success' as const, message },
  ]),
)

/** The success line, or an error whose control is no longer on the page (the issue moved meanwhile). */
export function DecisionNotice({ ctx }: { ctx: DecisionContext }) {
  if (ctx.error && ctx.panel && !panelShown(ctx.detail, ctx.panel)) {
    return (
      <p role="alert" className={styles.error}>
        {clip(ctx.error)}
      </p>
    )
  }
  return <Notice code={ctx.notice} notices={NOTICE_COPY} />
}
