import type { AnalysisInput, AnalysisOutput, EvidenceRef } from '../triage.types.js'

/** The text fields of each row an evidence ref may point at, keyed `${type}:${id}`. */
function rowsOf(input: AnalysisInput): Map<string, Record<string, string>> {
  const rows = new Map<string, Record<string, string>>()
  const put = (type: EvidenceRef['type'], id: string, fields: Record<string, unknown>) => {
    const text: Record<string, string> = {}
    for (const [k, v] of Object.entries(fields)) {
      if (v === null || v === undefined) continue
      text[k] = typeof v === 'string' ? v : JSON.stringify(v)
    }
    rows.set(`${type}:${id}`, text)
  }
  for (const r of input.reports) {
    put('bug', r.bugId, {
      reference: r.reference,
      title: r.title,
      description: r.description,
      preCondition: r.preCondition,
      stepsToReproduce: r.stepsToReproduce,
      expectedResult: r.expectedResult,
      actualResult: r.actualResult,
      featureName: r.featureName,
      severity: r.severity,
      status: r.status,
    })
    if (r.profile) {
      const {
        errorSignature,
        urls,
        endpoints,
        stackFrames,
        components,
        environment,
        evidence,
        missingInfo,
      } = r.profile
      put('profile', r.bugId, {
        errorSignature,
        urls,
        endpoints,
        stackFrames,
        components,
        environment,
        evidence,
        missingInfo,
      })
    }
  }
  for (const a of input.attachments)
    put('attachment', a.id, { name: a.name, mime: a.mime, kind: a.kind })
  for (const c of input.comments) put('comment', c.id, { body: c.body })
  for (const t of input.testReports) put('testReport', t.id, { result: t.result, notes: t.notes })
  for (const m of input.matches) put('match', m.id, { explanation: m.explanation, kind: m.kind })
  for (const i of input.history?.issues ?? [])
    put('issue', i.id, {
      reference: i.reference,
      title: i.title,
      status: i.status,
      rootCause: i.rootCause,
      component: i.component,
    })
  for (const d of input.history?.decisions ?? [])
    put('decision', d.id, { action: d.action, note: d.note, toValue: d.toValue })
  for (const t of input.testCases ?? [])
    put('testCase', t.id, { title: t.title, feature: t.feature })
  return rows
}

const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase()

/**
 * The refs that point at a row of this input (and at one of its fields, when named) and whose quote,
 * when given, really is in that field. A model may not cite what it was not shown.
 */
export function verifiedEvidence(
  input: AnalysisInput,
  refs: EvidenceRef[],
  rows = rowsOf(input),
): EvidenceRef[] {
  return refs.filter((ref) => {
    const row = rows.get(`${ref.type}:${ref.id}`)
    if (!row) return false
    if (ref.field !== undefined && !(ref.field in row)) return false
    if (!ref.quote) return true
    const quote = norm(ref.quote)
    const texts = ref.field !== undefined ? [row[ref.field]!] : Object.values(row)
    return texts.some((t) => norm(t).includes(quote))
  })
}

type ImpactValue = NonNullable<AnalysisOutput['IMPACT']>['value']

/**
 * IMPACT v2: each role and flag stays only when its quote really is in the input, and a role only when its
 * own words are in that quote. A failing one is dropped alone; the rest of the item is kept.
 */
function checkedImpact(
  input: AnalysisInput,
  v: ImpactValue,
  rows: Map<string, Record<string, string>>,
): ImpactValue {
  const quoted = (ref: EvidenceRef) =>
    !!ref.quote && verifiedEvidence(input, [ref], rows).length === 1
  const roles = v.roles?.filter(
    (r) => quoted(r.evidence) && norm(r.evidence.quote).includes(norm(r.role)),
  )
  const flags = v.flags?.filter((f) => quoted(f.evidence))
  return { ...v, ...(roles && { roles }), ...(flags && { flags }) }
}

export type VerifiedItem = {
  kind: keyof AnalysisOutput
} & NonNullable<AnalysisOutput[keyof AnalysisOutput]>

/** Every recommendation with its evidence checked; an item left with no real evidence is dropped. */
export function verifiedItems(input: AnalysisInput, out: AnalysisOutput): VerifiedItem[] {
  const rows = rowsOf(input)
  const items: VerifiedItem[] = []
  for (const kind of Object.keys(out) as (keyof AnalysisOutput)[]) {
    const item = out[kind]
    if (!item) continue
    const evidence = verifiedEvidence(input, item.evidence, rows)
    if (!evidence.length) continue
    items.push({
      ...item,
      kind,
      evidence,
      ...(kind === 'IMPACT' && { value: checkedImpact(input, out.IMPACT!.value, rows) }),
    } as VerifiedItem)
  }
  return items
}
