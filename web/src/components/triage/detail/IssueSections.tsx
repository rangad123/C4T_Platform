/**
 * The issue page sections, top to bottom: what changed, the description, the category, severity and
 * priority the AI set (one panel, three columns), duplicates, who works on it, and the likely cause. Short facts only; the
 * decision controls come in as slots. Presentational: no fetching, no `next/*`, so they render
 * under node:test. Every bug is named by the testers' reference, never the triage issue's.
 */
import type { ReactNode } from 'react'
import { Panel } from '@/components/admin/Panel'
import { titleCase } from '@/lib/admin/format'
import { formatPercent, plural } from '@/lib/triage/format'
import { categoryLabel } from '@/lib/triage/labels'
import { TriagePriorityBadge, TriageSeverityBadge } from '@/components/triage/TriageBadges'
import type { IssueDetail, MatchView, RecommendationView } from '@/lib/triage/types'
import { changePoints } from './changes'
import { currentText, recField } from './text'
import type { IssueSlots, IssueViewData, TriageBugRead } from './types'
import styles from './detail.module.css'

const NOT_GIVEN = 'Not given in the report'

/** A report field as text, or the plain "not given" when it is empty or blank. */
const given = (v: string | null | undefined) => (v?.trim() ? v.trim() : NOT_GIVEN)

/** Newest PROPOSED or ACCEPTED recommendation of a kind (the API's `latest` holds one per kind). */
export function latestRec(
  detail: IssueDetail,
  kind: RecommendationView['kind'],
): RecommendationView | undefined {
  return detail.recommendations.latest.find(
    (r) => r.kind === kind && (r.state === 'PROPOSED' || r.state === 'ACCEPTED'),
  )
}

function Facts({ rows }: { rows: readonly (readonly [string, ReactNode])[] }) {
  return (
    <dl className={styles.facts}>
      {rows.map(([label, value]) => (
        <div key={label} className={styles.fact}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  )
}

function environmentOf(bug: TriageBugRead): string | null {
  const parts = [
    bug.browser,
    [bug.osName, bug.osVersion].filter(Boolean).join(' ') || null,
    bug.deviceModel,
    bug.appVersion ? `app ${bug.appVersion}` : null,
    bug.networkType,
  ].filter(Boolean)
  return parts.length ? parts.join(' / ') : null
}

/** The earliest member report the reader could open. */
export function firstReport(data: IssueViewData): { bug: TriageBugRead; reference: string } | null {
  const ordered = [...data.detail.reports].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  for (const r of ordered) {
    const bug = data.bugs.get(r.bugId)
    if (bug) return { bug, reference: r.reference }
  }
  return null
}

/** The testers' references of the issue's reports, oldest first. */
export function bugReferences(detail: IssueDetail): string[] {
  return [...detail.reports]
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map((r) => r.reference)
}

// ─── Bug description analysis ─────────────────────────────────────────────

export function DescriptionSection({ data }: { data: IssueViewData }) {
  const { detail } = data
  const first = firstReport(data)
  const happening = currentText(detail.issue.summary, latestRec(detail, 'SUMMARY'), (r) =>
    recField(r, 'text'),
  )
  const missing = detail.plan.missing.slice(0, 3).map((m) => m.text.replace(/^Missing:\s*/i, ''))
  const testers = new Set(detail.reports.map((r) => r.reportedBy.id)).size
  return (
    <Panel title="Bug Description Analysis">
      <div className={styles.stack}>
        <p className={styles.text}>
          {happening?.text ?? first?.bug.description ?? 'Open a report to read its description.'}
        </p>
        <Facts
          rows={[
            ['Expected', given(first?.bug.expectedResult)],
            ['Actual', given(first?.bug.actualResult)],
            ['Environment', given(first && environmentOf(first.bug))],
            [
              'Reported in',
              <>
                {detail.reports.map((r, i) => (
                  <span key={r.bugId}>
                    {i > 0 ? ', ' : ''}
                    <a className={styles.link} href={`${data.portalBase}/bugs/${r.bugId}`}>
                      {r.reference}
                    </a>
                  </span>
                ))}{' '}
                by {plural(testers, 'tester')}
              </>,
            ],
            ...(missing.length ? ([['Missing', missing.join('; ')]] as const) : []),
          ]}
        />
        {first?.bug.stepsToReproduce.trim() ? (
          <details className={styles.details}>
            <summary>Steps to reproduce</summary>
            <p className={styles.text}>{first.bug.stepsToReproduce}</p>
          </details>
        ) : null}
      </div>
    </Panel>
  )
}

// ─── Category, severity and priority ──────────────────────────────────────

/** One column of the result: its label, the value, and the short reasons behind it. */
function ResultColumn({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className={styles.pairCell} data-column={label}>
      <h3 className={styles.subheading}>{label}</h3>
      {children}
    </div>
  )
}

/** Category, severity and priority as the AI set them, side by side. A person's own value shows as theirs. */
export function TriageResultSection({ data, slots }: { data: IssueViewData; slots: IssueSlots }) {
  const { detail } = data
  const { assessment } = detail
  const ai = latestRec(detail, 'CLASSIFICATION')
  const area =
    (ai ? recField(ai, 'area') : null) ??
    (detail.plan.components
      .map((c) => c.name)
      .slice(0, 3)
      .join(', ') ||
      'Not identified')
  const first = firstReport(data)
  const bySeverity = detail.issue.severity !== null
  const byPriority = detail.issue.priority !== null
  // The floors first (they decided the priority), then the factors that added the most points.
  const why = [...assessment.factors]
    .filter((f) => f.points > 0 || f.code.startsWith('FLOOR') || f.code === 'AI_PRIORITY')
    .sort(
      (a, b) =>
        Number(b.code.startsWith('FLOOR') || b.code === 'AI_PRIORITY') -
          Number(a.code.startsWith('FLOOR') || a.code === 'AI_PRIORITY') || b.points - a.points,
    )
    .slice(0, 3)
  return (
    <Panel title="Category, Severity and Priority">
      <div className={styles.triple}>
        <ResultColumn label="Category">
          <p className={styles.text}>{categoryLabel(assessment.category)}</p>
          <Facts
            rows={[
              ['Area', area],
              ['Reproducibility', first ? titleCase(first.bug.reproducibility) : NOT_GIVEN],
            ]}
          />
        </ResultColumn>
        <ResultColumn label="Severity">
          <div className={styles.row}>
            <TriageSeverityBadge severity={assessment.effective.severity} />
            <span className={styles.muted}>
              {bySeverity
                ? 'Set by a person'
                : `AI confidence ${formatPercent(assessment.confidence.value)}`}
            </span>
          </div>
          {bySeverity && assessment.recommended.severity !== assessment.effective.severity ? (
            <p className={styles.muted}>
              The AI recommended {titleCase(assessment.recommended.severity)}.
            </p>
          ) : null}
          <ul className={styles.list}>
            {assessment.severityReasons.slice(0, 2).map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>
          {slots.severity}
        </ResultColumn>
        <ResultColumn label="Priority">
          <div className={styles.row}>
            <TriagePriorityBadge priority={assessment.effective.priority} />
            <span className={styles.muted}>
              {byPriority ? 'Set by a person' : `Score ${assessment.recommended.score}`}
            </span>
          </div>
          {byPriority && assessment.recommended.priority !== assessment.effective.priority ? (
            <p className={styles.muted}>The AI recommended {assessment.recommended.priority}.</p>
          ) : null}
          <ul className={styles.list}>
            {why.map((f) => (
              <li key={f.code}>{f.sentence}</li>
            ))}
          </ul>
          {slots.priority}
        </ResultColumn>
      </div>
    </Panel>
  )
}

// ─── Summary of changes ──────────────────────────────────────────────────────

export function ChangesSection({ data }: { data: IssueViewData }) {
  const { detail } = data
  const points = changePoints(
    detail,
    [...data.bugs.values()].map((b) => b.type),
    { bugs: new Map(detail.reports.map((r) => [r.bugId, r.reference])), issues: new Map() },
  )
  return (
    <Panel title="Summary of Changes">
      {points.length ? (
        <ul className={styles.list}>
          {points.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      ) : (
        <p className={styles.text}>Nothing has changed since the reports came in.</p>
      )}
    </Panel>
  )
}

// ─── Duplicate detection ──────────────────────────────────────────────────

const DUPLICATE_KINDS = ['EXACT_DUPLICATE', 'LIKELY_DUPLICATE']

/** Pairs flagged as the same problem that were not merged: a person has not decided. */
export function unmergedDuplicates(detail: IssueDetail): MatchView[] {
  return detail.matches.filter((m) => m.state === 'PROPOSED' && DUPLICATE_KINDS.includes(m.kind))
}

export function DuplicateSection({ data, slots }: { data: IssueViewData; slots: IssueSlots }) {
  const { detail } = data
  const ordered = [...detail.reports].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  const [original, ...merged] = ordered
  const flagged = unmergedDuplicates(detail)
  const why = (bugId: string) =>
    detail.matches.find(
      (m) => m.state === 'ACCEPTED' && (m.bugId === bugId || m.candidateBugId === bugId),
    )
  return (
    <Panel title="Duplicate Detection">
      <div className={styles.stack}>
        {merged.length > 0 && original ? (
          <>
            <p className={styles.text}>
              {plural(merged.length, 'duplicate report')} merged into {original.reference}.
            </p>
            <ul className={styles.plainList}>
              {merged.map((r) => {
                const m = why(r.bugId)
                return (
                  <li key={r.bugId} className={styles.item} data-report={r.reference}>
                    <a className={styles.link} href={`${data.portalBase}/bugs/${r.bugId}`}>
                      {r.reference}
                    </a>
                    {': '}
                    {r.title}
                    {m ? (
                      <span className={styles.muted}> ({formatPercent(m.confidence)} match)</span>
                    ) : null}
                    {slots.report?.(r.bugId)}
                  </li>
                )
              })}
            </ul>
          </>
        ) : null}
        {flagged.length > 0 ? (
          <ul className={styles.plainList}>
            {flagged.map((m) => (
              <li key={m.id} className={styles.item} data-match={m.id}>
                {m.bugReference} may repeat {m.candidateReference} ({formatPercent(m.confidence)}{' '}
                match). It is a separate bug for now.
              </li>
            ))}
          </ul>
        ) : null}
        {merged.length === 0 && flagged.length === 0 ? (
          <p className={styles.text}>No duplicates found.</p>
        ) : null}
      </div>
    </Panel>
  )
}

// ─── Developer assignment ─────────────────────────────────────────────────

export function AssignmentSection({ data, slots }: { data: IssueViewData; slots: IssueSlots }) {
  const { assignee } = data.detail.issue
  return (
    <Panel title="Developer Assignment">
      <div className={styles.stack}>
        <p className={styles.text}>{assignee ? assignee.name : 'Not assigned yet.'}</p>
        {slots.assign}
      </div>
    </Panel>
  )
}

// ─── Root cause analysis ──────────────────────────────────────────────────

export function RootCauseSection({ data }: { data: IssueViewData }) {
  const { detail } = data
  const rec = latestRec(detail, 'ROOT_CAUSE')
  const cause = currentText(detail.issue.rootCause, rec, (r) => recField(r, 'hypothesis'))
  const component = rec ? recField(rec, 'component') : null
  const steps = detail.plan.investigate.slice(0, 3)
  return (
    <Panel title="Root Cause Analysis">
      <div className={styles.stack}>
        <p className={styles.text}>{cause?.text ?? 'Not analysed yet.'}</p>
        {component ? <p className={styles.muted}>Component: {component}</p> : null}
        {steps.length ? (
          <>
            <h3 className={styles.subheading}>Next steps</h3>
            <ol className={styles.list}>
              {steps.map((s) => (
                <li key={s.text}>{s.text}</li>
              ))}
            </ol>
          </>
        ) : null}
      </div>
    </Panel>
  )
}
