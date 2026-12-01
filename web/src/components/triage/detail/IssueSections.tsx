/**
 * The issue page sections (PHASE_3_DESIGN §4), top to bottom, plain words first.
 * Presentational only: no fetching, no `next/*`, so they render under node:test.
 * What nobody needs in order to act sits in a closed <details>.
 */
import type { ReactNode } from 'react'
import { Panel } from '@/components/admin/Panel'
import { AttachmentIdentity } from '@/components/admin/AttachmentIdentity'
import { RecordingLink } from '@/components/admin/RecordingLink'
import { AiMark } from '@/components/triage/AiMark'
import { formatDate, formatDateTime, titleCase } from '@/lib/admin/format'
import { evidenceLabel, type EvidenceIndex } from '@/lib/triage/evidence'
import { controlsFor } from '@/lib/triage/decisions'
import { formatPercent, plural } from '@/lib/triage/format'
import { MATCH_KIND_LABELS, severityLabel, statusLabel } from '@/lib/triage/labels'
import type {
  EvidenceRef,
  IssueDetail,
  MatchView,
  RecommendationView,
  Sourced,
} from '@/lib/triage/types'
import {
  MISSING_INFO_TEXT,
  acceptedBy,
  currentText,
  decisionSentence,
  environmentText,
  historySentences,
  peopleIndex,
  recField,
  requestInfoText,
} from './text'
import type { IssueSlots, IssueViewData, TriageBugRead } from './types'
import styles from './detail.module.css'

const NOT_GIVEN = 'Not given in the report'

export function TechnicalDetail({
  children,
  label = 'Technical detail',
  testId,
}: {
  children: ReactNode
  label?: string
  testId?: string
}) {
  return (
    <details className={styles.details} data-testid={testId}>
      <summary>{label}</summary>
      <div className={styles.stack}>{children}</div>
    </details>
  )
}

/** The AI mark for a recommendation, with who accepted it. Only ever for `source: 'AI'`. */
function RecMark({ detail, rec }: { detail: IssueDetail; rec: RecommendationView }) {
  if (rec.source !== 'AI') return null
  return (
    <AiMark
      state={rec.state}
      actorName={rec.state === 'ACCEPTED' ? acceptedBy(detail, rec.id) : null}
      model={rec.model}
      promptVersion={rec.promptVersion}
    />
  )
}

function EvidenceList({ refs, index }: { refs: readonly EvidenceRef[]; index: EvidenceIndex }) {
  if (refs.length === 0) return null
  return (
    <ul className={styles.list}>
      {refs.map((ref, i) => (
        <li key={`${ref.type}-${ref.id}-${ref.field ?? ''}-${i}`}>{evidenceLabel(ref, index)}</li>
      ))}
    </ul>
  )
}

/** Newest PROPOSED or ACCEPTED recommendation of a kind (the API's `latest` holds one per kind). */
export function latestRec(
  detail: IssueDetail,
  kind: RecommendationView['kind'],
): RecommendationView | undefined {
  return detail.recommendations.latest.find(
    (r) => r.kind === kind && (r.state === 'PROPOSED' || r.state === 'ACCEPTED'),
  )
}

function Reported({ text }: { text: string | null | undefined }) {
  return text?.trim() ? (
    <p className={styles.text}>{text}</p>
  ) : (
    <p className={styles.muted}>{NOT_GIVEN}</p>
  )
}

// ─── 1. What is happening ────────────────────────────────────────────────────

export function SummarySection({ data, slots }: { data: IssueViewData; slots: IssueSlots }) {
  const { detail } = data
  const rec = latestRec(detail, 'SUMMARY')
  const current = currentText(detail.issue.summary, rec, (r) => recField(r, 'text'))
  const other = rec && current?.rec === null && rec.state === 'PROPOSED' ? rec : null
  if (!current && !other) return null
  return (
    <Panel title="What is happening">
      <div className={styles.stack}>
        {current ? (
          <>
            {current.rec ? <RecMark detail={detail} rec={current.rec} /> : null}
            <p className={styles.text}>{current.text}</p>
            {current.rec ? (
              <>
                <TechnicalDetail label="Why the AI says this">
                  <p className={styles.muted}>{current.rec.rationale}</p>
                  <EvidenceList refs={current.rec.evidence} index={data.index} />
                </TechnicalDetail>
                {current.rec.state === 'PROPOSED' ? slots.recommendation?.(current.rec) : null}
              </>
            ) : null}
          </>
        ) : null}
        {other ? (
          <div className={styles.item}>
            <RecMark detail={detail} rec={other} />
            <p className={styles.text}>{recField(other, 'text')}</p>
            {slots.recommendation?.(other)}
          </div>
        ) : null}
      </div>
    </Panel>
  )
}

// ─── 2. What triage did ──────────────────────────────────────────────────────

/** "Priority P1. Set by a person; the suggestion was P2." / "Suggested priority P2." */
function valueSentence(kind: 'Priority' | 'Severity', human: string | null, suggested: string) {
  return human
    ? `${kind} ${human}. Set by a person; the suggestion was ${suggested}.`
    : `Suggested ${kind.toLowerCase()} ${suggested}.`
}

/** The steps triage took on this issue, in plain sentences, then its suggestion. */
export function TriageDoneSection({ data, slots }: { data: IssueViewData; slots: IssueSlots }) {
  const { detail, index } = data
  const { assessment, issue, reports } = detail
  const { recommended } = assessment
  // The API lists runs newest first.
  const last = detail.runs.find((r) => r.kind === 'ANALYSE')
  const proposed = currentMatches(detail).filter((m) => m.state === 'PROPOSED').length
  return (
    <Panel title="Triage summary">
      <div className={styles.stack}>
        <ul className={styles.list}>
          <li>
            {reports.length > 1
              ? `${reports.length} reports grouped into this issue.`
              : `Created from ${reports[0] ? refOf(index, reports[0].bugId) : 'one report'}.`}
          </li>
          <li data-run={last?.status}>
            {!last
              ? 'Not analysed by AI yet.'
              : last.status === 'DONE'
                ? `AI analysis done on ${formatDateTime(last.finishedAt ?? last.createdAt)}${last.model ? ` with ${last.model}` : ''}.`
                : last.status === 'BLOCKED' || last.status === 'FAILED'
                  ? `AI analysis failed. ${last.message ?? ''}`
                  : 'AI analysis is running.'}
          </li>
          {last?.status === 'DONE' ? (
            <li>
              {proposed > 0
                ? `${plural(proposed, 'possible duplicate')} to review.`
                : 'No possible duplicates to review.'}
            </li>
          ) : null}
          <li data-testid={issue.severity ? 'severity-human' : undefined}>
            {valueSentence(
              'Severity',
              issue.severity ? severityLabel(issue.severity).label : null,
              severityLabel(recommended.severity).label,
            )}
          </li>
          <li data-testid={issue.priority ? 'priority-human' : undefined}>
            {valueSentence('Priority', issue.priority, recommended.priority)}
          </li>
        </ul>
        {slots.analyse}
        {slots.severityPriority}
      </div>
    </Panel>
  )
}

// ─── 3. How to reproduce ─────────────────────────────────────────────────────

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

function ExpectedActual({ bug }: { bug: TriageBugRead }) {
  return (
    <div className={styles.pair}>
      <div className={styles.pairCell}>
        <h3 className={styles.subheading}>Expected</h3>
        <Reported text={bug.expectedResult} />
      </div>
      <div className={styles.pairCell}>
        <h3 className={styles.subheading}>Actual</h3>
        <Reported text={bug.actualResult} />
      </div>
    </div>
  )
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

export function ReproduceSection({ data }: { data: IssueViewData }) {
  const first = firstReport(data)
  return (
    <Panel title="How to reproduce">
      {first ? (
        <div className={styles.stack}>
          <p className={styles.muted}>
            From{' '}
            <a className={styles.link} href={`${data.portalBase}/bugs/${first.bug.id}`}>
              {first.reference}
            </a>
            , the first report. Its screenshots and recordings are there.
          </p>
          {first.bug.preCondition ? (
            <>
              <h3 className={styles.subheading}>Before you start</h3>
              <Reported text={first.bug.preCondition} />
            </>
          ) : null}
          <h3 className={styles.subheading}>Steps</h3>
          <Reported text={first.bug.stepsToReproduce} />
          <ExpectedActual bug={first.bug} />
          {environmentOf(first.bug) ? (
            <>
              <h3 className={styles.subheading}>Environment</h3>
              <Reported text={environmentOf(first.bug)} />
            </>
          ) : null}
        </div>
      ) : (
        <p className={styles.muted}>Open a report below to read its steps.</p>
      )}
    </Panel>
  )
}

// ─── 4. Reports ──────────────────────────────────────────────────────────────

function joinedText(r: IssueDetail['reports'][number]): string {
  if (r.source === 'HUMAN') return 'Linked by a person'
  if (r.source === 'AI') return 'Linked from an AI match'
  return r.matchId ? 'Added automatically as an exact duplicate' : 'Started this issue'
}

function personText(p: { firstName: string | null; lastName: string | null } | null): string {
  return p ? [p.firstName, p.lastName].filter(Boolean).join(' ') || 'Someone' : 'Someone'
}

function BugBody({ bug, portalBase }: { bug: TriageBugRead; portalBase: string }) {
  return (
    <div className={styles.stack}>
      <h4 className={styles.subheading}>Description</h4>
      <Reported text={bug.description} />
      <h4 className={styles.subheading}>Steps</h4>
      <Reported text={bug.stepsToReproduce} />
      <ExpectedActual bug={bug} />
      <h4 className={styles.subheading}>Environment</h4>
      <Reported text={environmentOf(bug)} />
      <h4 className={styles.subheading}>Attachments</h4>
      <RecordingLink url={bug.videoUrl} />
      {bug.attachments.length ? (
        <ul className={styles.plainList}>
          {bug.attachments.map((a) => (
            <li key={a.id}>
              <AttachmentIdentity
                originalName={a.file.originalName}
                mimeType={a.file.mimeType}
                sizeBytes={a.file.sizeBytes}
                createdAt={a.createdAt}
                downloadUrl={a.file.downloadUrl}
              />
            </li>
          ))}
        </ul>
      ) : bug.videoUrl ? null : (
        <p className={styles.muted}>Nothing attached.</p>
      )}
      <h4 className={styles.subheading}>Comments</h4>
      {bug.comments.length ? (
        <ul className={styles.plainList}>
          {bug.comments.map((c) => (
            <li key={c.id} className={styles.item}>
              <span className={styles.muted}>
                {personText(c.author)} · {formatDateTime(c.createdAt)}
                {c.isInternal ? ' · Internal note' : ''}
              </span>
              <p className={styles.text}>{c.body}</p>
            </li>
          ))}
        </ul>
      ) : (
        <p className={styles.muted}>No comments yet.</p>
      )}
      <a className={styles.link} href={`${portalBase}/bugs/${bug.id}`}>
        Comment on {bug.reference}
      </a>
    </div>
  )
}

export function ReportsSection({ data, slots }: { data: IssueViewData; slots: IssueSlots }) {
  const { detail } = data
  const reporters = new Set(detail.reports.map((r) => r.reportedBy.id)).size
  return (
    <Panel
      title="Reports"
      description={`${plural(detail.reports.length, 'report')} from ${plural(reporters, 'tester')}. Comments are on each report.`}
    >
      <ul className={styles.plainList}>
        {detail.reports.map((r) => {
          const bug = data.bugs.get(r.bugId)
          return (
            <li key={r.bugId} className={styles.item} data-report={r.reference}>
              <div className={styles.row}>
                <a className={styles.link} href={`${data.portalBase}/bugs/${r.bugId}`}>
                  {r.reference}
                </a>
                <span className={styles.chip}>{titleCase(r.status)}</span>
              </div>
              <p className={styles.text}>{r.title}</p>
              <p className={styles.muted}>
                {r.reportedBy.name} · {formatDate(r.createdAt)} · {severityLabel(r.severity).label}{' '}
                · {joinedText(r)}
              </p>
              {r.profile?.missingInfo.length ? (
                <div className={styles.row}>
                  {r.profile.missingInfo.map((code) => (
                    <span key={code} className={styles.chip}>
                      {MISSING_INFO_TEXT[code] ?? code}
                    </span>
                  ))}
                </div>
              ) : null}
              {bug ? (
                <TechnicalDetail label="Full report">
                  <BugBody bug={bug} portalBase={data.portalBase} />
                </TechnicalDetail>
              ) : (
                <p className={styles.muted}>Open {r.reference} for the full report.</p>
              )}
              {slots.report?.(r.bugId)}
            </li>
          )
        })}
      </ul>
    </Panel>
  )
}

// ─── 5. Possible duplicates ──────────────────────────────────────────────────

function refOf(index: EvidenceIndex, bugId: string): string {
  return index.bugs.get(bugId) ?? 'another report'
}

export function currentMatches(detail: IssueDetail): MatchView[] {
  const rank = (m: MatchView) => (m.state === 'PROPOSED' ? 0 : 1)
  return detail.matches
    .filter((m) => m.state === 'PROPOSED' || m.state === 'ACCEPTED')
    .sort((a, b) => rank(a) - rank(b))
}

export function MatchesSection({ data, slots }: { data: IssueViewData; slots: IssueSlots }) {
  const { detail, index } = data
  const matches = currentMatches(detail)
  const shared = detail.impact.sharedCause
  if (matches.length === 0 && shared.length === 0) return null
  return (
    <Panel title="Possible duplicates">
      <div className={styles.stack}>
        {matches.length ? (
          <ul className={styles.plainList}>
            {matches.map((m) => (
              <li key={m.id} className={styles.item} data-match={m.id}>
                <div className={styles.row}>
                  <strong>{MATCH_KIND_LABELS[m.kind] ?? m.kind}</strong>
                  <span className={styles.tabular}>{formatPercent(m.confidence)}</span>
                  {m.method === 'AI' ? <AiMark state={m.state} /> : null}
                  {m.state === 'ACCEPTED' ? <span className={styles.chip}>Accepted</span> : null}
                </div>
                <p className={styles.muted}>
                  {refOf(index, m.bugId)} and {refOf(index, m.candidateBugId)}
                </p>
                <p className={styles.text}>{m.explanation}</p>
                {m.signals.length ? (
                  <TechnicalDetail label="Why they match">
                    <ul className={styles.list}>
                      {m.signals.map((s, i) => (
                        <li key={i}>
                          {s.signal}: {s.detail}
                        </li>
                      ))}
                    </ul>
                  </TechnicalDetail>
                ) : null}
                {m.state === 'PROPOSED' ? slots.match?.(m) : null}
              </li>
            ))}
          </ul>
        ) : null}
        {shared.length ? (
          <>
            <h3 className={styles.subheading}>Other issues</h3>
            <ul className={styles.list}>
              {shared.map((s, i) => (
                <li key={`${s.other.id}-${i}`}>
                  <a className={styles.link} href={`${data.portalBase}/triage/${s.other.id}`}>
                    {s.other.reference}
                  </a>{' '}
                  {s.other.title} ({statusLabel(s.other.status).label}){' '}
                  {s.likelySame ? 'may be the same issue (consider merging)' : 'may share a cause'}:{' '}
                  {s.detail}
                </li>
              ))}
            </ul>
          </>
        ) : null}
        {detail.group?.reasons.length ? (
          <p className={styles.muted}>Grouped because: {detail.group.reasons.join('; ')}</p>
        ) : null}
      </div>
    </Panel>
  )
}

// ─── 6. Likely cause ─────────────────────────────────────────────────────────

const COMPONENT_SOURCE: Record<string, string> = {
  human: 'set by a person',
  feature: 'from the feature',
  profile: 'from the report data',
}

export function CauseSection({ data, slots }: { data: IssueViewData; slots: IssueSlots }) {
  const { detail, index } = data
  const rec = latestRec(detail, 'ROOT_CAUSE')
  const current = currentText(detail.issue.rootCause, rec, (r) => recField(r, 'hypothesis'))
  const other = rec && current?.rec === null && rec.state === 'PROPOSED' ? rec : null
  const similar = detail.history.similarRootCauses
  if (!current && !other && !detail.plan.components.length && !similar.length) return null
  return (
    <Panel title="Likely cause">
      <div className={styles.stack}>
        {current ? (
          <>
            {current.rec ? <RecMark detail={detail} rec={current.rec} /> : null}
            <p className={styles.text}>{current.text}</p>
            {current.rec && recField(current.rec, 'component') ? (
              <p className={styles.muted}>Component: {recField(current.rec, 'component')}</p>
            ) : null}
            {current.rec ? (
              <>
                <TechnicalDetail label="Why the AI says this">
                  <p className={styles.muted}>{current.rec.rationale}</p>
                  <EvidenceList refs={current.rec.evidence} index={index} />
                </TechnicalDetail>
                {current.rec.state === 'PROPOSED' ? slots.recommendation?.(current.rec) : null}
              </>
            ) : null}
          </>
        ) : null}
        {other ? (
          <div className={styles.item}>
            <RecMark detail={detail} rec={other} />
            <p className={styles.text}>{recField(other, 'hypothesis')}</p>
            {slots.recommendation?.(other)}
          </div>
        ) : null}
        {detail.plan.components.length ? (
          <>
            <h3 className={styles.subheading}>Likely components</h3>
            <ul className={styles.list}>
              {detail.plan.components.map((c) => (
                <li key={c.name}>
                  <span className={styles.row}>
                    {c.name}
                    {c.source === 'ai' ? (
                      <AiMark state={rec?.state ?? 'PROPOSED'} />
                    ) : (
                      <span className={styles.muted}>{COMPONENT_SOURCE[c.source] ?? c.source}</span>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          </>
        ) : null}
        {similar.length ? (
          <TechnicalDetail label={`Similar causes in this project (${similar.length})`}>
            <ul className={styles.list}>
              {similar.map((s) => (
                <li key={s.issueId}>
                  <a className={styles.link} href={`${data.portalBase}/triage/${s.issueId}`}>
                    {s.reference}
                  </a>
                  : {s.rootCause}
                  {s.component ? ` (${s.component})` : ''}
                </li>
              ))}
            </ul>
          </TechnicalDetail>
        ) : null}
      </div>
    </Panel>
  )
}

// ─── 7. Impact ───────────────────────────────────────────────────────────────

function SourcedBlock<T>({
  title,
  items,
  render,
}: {
  title: string
  items: readonly Sourced<T>[]
  render: (v: T) => string
}) {
  if (!items.length) return null
  return (
    <div className={styles.stack}>
      <h3 className={styles.subheading}>
        {title} ({items.length})
      </h3>
      <ul className={styles.list}>
        {items.map((s, i) => (
          <li key={i}>
            {render(s.value)}{' '}
            <span className={`${styles.muted} ${styles.tabular}`}>
              in {plural(s.count, 'report')}
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}

const asText = (v: string) => v

export function ImpactSection({ data, slots }: { data: IssueViewData; slots: IssueSlots }) {
  const { detail } = data
  const { impact } = detail
  const rec = latestRec(detail, 'IMPACT')
  const notYet = impact.environments.notYetReportedOn
  const hasTests = impact.testCases.length > 0 || impact.executions.length > 0
  const said = rec ? recField(rec, 'text') : null
  const hasPlaces = impact.pages.length > 0 || impact.endpoints.length > 0
  const hasLists = [
    impact.functionality,
    impact.workflows,
    impact.environments.reportedOn,
    notYet,
    impact.roles,
  ].some((list) => list.length > 0)
  if (!said && !hasLists && !hasTests && !hasPlaces) return null
  return (
    <Panel title="Impact">
      <div className={styles.stack}>
        {rec && recField(rec, 'text') ? (
          <div className={styles.stack}>
            <RecMark detail={detail} rec={rec} />
            <p className={styles.text}>{recField(rec, 'text')}</p>
            {rec.state === 'PROPOSED' ? slots.recommendation?.(rec) : null}
          </div>
        ) : null}
        <SourcedBlock title="Affected functionality" items={impact.functionality} render={asText} />
        <SourcedBlock title="Affected workflows" items={impact.workflows} render={asText} />
        <SourcedBlock
          title="Reported on"
          items={impact.environments.reportedOn}
          render={environmentText}
        />
        {notYet.length ? (
          <div className={styles.stack}>
            <h3 className={styles.subheading}>
              Not reported on yet (worth retesting) ({notYet.length})
            </h3>
            <ul className={styles.list}>
              {notYet.map((t) => (
                <li key={t}>{t}</li>
              ))}
            </ul>
          </div>
        ) : null}
        {impact.roles.length ? (
          <div className={styles.stack}>
            <h3 className={styles.subheading}>Who is affected ({impact.roles.length})</h3>
            <AiMark
              state={rec?.state ?? 'PROPOSED'}
              model={rec?.model}
              promptVersion={rec?.promptVersion}
            />
            <ul className={styles.list}>
              {impact.roles.map((r, i) => (
                <li key={i}>{r.value}</li>
              ))}
            </ul>
          </div>
        ) : null}
        {hasTests ? (
          <TechnicalDetail
            label={`Tests (${impact.testCases.length + impact.executions.length})`}
            testId="impact-tests"
          >
            <h3 className={styles.subheading}>Related test cases ({impact.testCases.length})</h3>
            {impact.testCases.length ? (
              <ul className={styles.list}>
                {impact.testCases.map((t) => (
                  <li key={t.id}>
                    {t.title}
                    {t.feature ? ` (${t.feature})` : ''}
                  </li>
                ))}
              </ul>
            ) : null}
            <h3 className={styles.subheading}>Test runs ({impact.executions.length})</h3>
            {impact.executions.length ? (
              <ul className={styles.list}>
                {impact.executions.map((x) => (
                  <li key={x.id}>
                    {titleCase(x.result)} on {formatDate(x.createdAt)}
                    {x.browsers || x.devices
                      ? `, ${[x.browsers, x.devices].filter(Boolean).join(' / ')}`
                      : ''}
                  </li>
                ))}
              </ul>
            ) : null}
          </TechnicalDetail>
        ) : null}
        {hasPlaces ? (
          <TechnicalDetail>
            <SourcedBlock title="Pages" items={impact.pages} render={asText} />
            <SourcedBlock title="Endpoints" items={impact.endpoints} render={asText} />
          </TechnicalDetail>
        ) : null}
      </div>
    </Panel>
  )
}

// ─── 8. History ──────────────────────────────────────────────────────────────

export function HistorySection({ data }: { data: IssueViewData }) {
  const { detail, index } = data
  const h = detail.history
  const people = peopleIndex(detail)
  const sentences = historySentences(h, index, people)
  const empty =
    sentences.length === 0 &&
    h.previouslyReported.length === 0 &&
    h.areas.length === 0 &&
    h.environments.length === 0 &&
    h.priorDecisions.length === 0
  if (empty) return null
  return (
    <Panel title="History">
      <div className={styles.stack}>
        {sentences.length ? (
          <ul className={styles.list}>
            {sentences.map((s, i) => (
              <li key={i}>{s}</li>
            ))}
          </ul>
        ) : null}
        {h.previouslyReported.length ? (
          <>
            <h3 className={styles.subheading}>Reported before</h3>
            <ul className={styles.list}>
              {h.previouslyReported.map((p) => (
                <li key={p.issueId}>
                  <a className={styles.link} href={`${data.portalBase}/triage/${p.issueId}`}>
                    {p.reference}
                  </a>{' '}
                  ({statusLabel(p.status).label}){p.note ? `: ${p.note}` : ''}
                </li>
              ))}
            </ul>
          </>
        ) : null}
        {h.areas.length || h.environments.length || h.priorDecisions.length ? (
          <TechnicalDetail label="More history">
            {h.areas.length ? (
              <>
                <h3 className={styles.subheading}>Same area</h3>
                <ul className={styles.list}>
                  {h.areas.map((a) => (
                    <li key={a.area}>
                      {a.area}: {plural(a.issueCount, 'other issue')}, {a.reopenedCount} reopened
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
            {h.environments.length ? (
              <>
                <h3 className={styles.subheading}>Same environment</h3>
                <ul className={styles.list}>
                  {h.environments.map((e) => (
                    <li key={`${e.dimension}-${e.value}`}>
                      {e.value} ({e.dimension}): also in {plural(e.otherIssueCount, 'other issue')}
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
            {h.priorDecisions.length ? (
              <>
                <h3 className={styles.subheading}>Earlier decisions in this project</h3>
                <ul className={styles.list}>
                  {h.priorDecisions.map((d) => (
                    <li key={d.decisionId}>
                      {formatDate(d.at)}:{' '}
                      {decisionSentence(
                        { action: d.action, fromValue: null, toValue: null, bugId: null },
                        index,
                        people,
                      )}
                      {d.note ? `: ${d.note}` : ''}
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
          </TechnicalDetail>
        ) : null}
      </div>
    </Panel>
  )
}

// ─── 9. What to do next ──────────────────────────────────────────────────────

export function PlanSection({ data, slots }: { data: IssueViewData; slots: IssueSlots }) {
  const { detail } = data
  const { plan } = detail
  const asked = requestInfoText(plan.requestInfo)
  const recs = (['INVESTIGATION', 'MISSING_INFO'] as const)
    .map((k) => latestRec(detail, k))
    .filter((r): r is RecommendationView => !!r && r.state === 'PROPOSED')
  const canAsk = controlsFor(detail).has('REQUEST_INFO')
  const nothing =
    !plan.investigate.length && !plan.missing.length && !plan.together.length && !asked && !canAsk
  if (nothing) return null
  return (
    <Panel title="What to do next">
      <div className={styles.stack}>
        {plan.investigate.length ? (
          <ol className={styles.list}>
            {plan.investigate.map((s, i) => (
              <li key={i}>
                <span className={styles.stack}>
                  <span>{s.text}</span>
                  {s.source === 'ai' ? (
                    <AiMark state={latestRec(detail, 'INVESTIGATION')?.state ?? 'PROPOSED'} />
                  ) : (
                    <span className={styles.muted}>From the report data</span>
                  )}
                </span>
              </li>
            ))}
          </ol>
        ) : null}
        {recs.length ? (
          <div className={styles.row}>
            {recs.map((r) => (
              <span key={r.id}>{slots.recommendation?.(r)}</span>
            ))}
          </div>
        ) : null}

        {plan.missing.length ? (
          <>
            <h3 className={styles.subheading}>Missing information</h3>
            <ul className={styles.list}>
              {plan.missing.map((m, i) => (
                <li key={i}>
                  <span className={styles.row}>
                    {m.text}
                    {m.source === 'ai' ? (
                      <AiMark state={latestRec(detail, 'MISSING_INFO')?.state ?? 'PROPOSED'} />
                    ) : null}
                  </span>
                </li>
              ))}
            </ul>
          </>
        ) : null}
        {asked ? <p className={styles.muted}>{asked}</p> : null}
        {slots.requestInfo}

        {plan.together.length ? (
          <>
            <h3 className={styles.subheading}>Investigate together</h3>
            <ul className={styles.list}>
              {plan.together.map((t) => (
                <li key={t.issueId}>
                  <a className={styles.link} href={`${data.portalBase}/triage/${t.issueId}`}>
                    {t.reference}
                  </a>
                  : {t.reason}
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </div>
    </Panel>
  )
}

// ─── 10. Activity ────────────────────────────────────────────────────────────

/** Every decision, newest first, and the first report date. */
export function ActivitySection({ data }: { data: IssueViewData }) {
  const { detail, index } = data
  const people = peopleIndex(detail)
  const rows = [...detail.decisions].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  return (
    <Panel title="Activity" description="Every change, newest first.">
      <div className={styles.stack}>
        {rows.length ? (
          <ul className={styles.plainList}>
            {rows.map((d) => (
              <li key={d.id} className={styles.item} data-decision={d.action}>
                <span className={styles.muted}>
                  {d.source === 'SYSTEM' || !d.actor ? 'Automatic' : d.actor.name} ·{' '}
                  {formatDateTime(d.createdAt)}
                </span>
                <p className={styles.text}>{decisionSentence(d, index, people)}</p>
                {d.note ? <p className={styles.text}>“{d.note}”</p> : null}
              </li>
            ))}
          </ul>
        ) : (
          <p className={styles.muted}>No decisions yet.</p>
        )}
        <p className={styles.muted}>First reported {formatDate(detail.issue.firstReportedAt)}.</p>
      </div>
    </Panel>
  )
}
