import { createHash } from 'node:crypto'
import type { BugForTriage, MissingInfoCode, ReportFacts } from '../triage.types.js'

/**
 * Pure extraction of triage facts from one bug report.
 *
 * Rules: nothing here invents a value. A field the report does not state stays
 * null or empty and, where triage needs it, adds a missing-information code.
 * The original report is only read; the result is a derived view.
 */

export const NORMALISER_VERSION = 3

export type EvidenceKind = EvidenceItem['kind']
type EvidenceItem = ReportFacts['evidence'][number]
type Environment = ReportFacts['environment']

// ─── text helpers ───────────────────────────────────────────────────────────

/** Empty, or a placeholder a person types to get past a required field. */
const PLACEHOLDER =
  /^(n\/?a|na|none|nil|null|[-–—]+|\.+|tbd|todo|same|same as above|see above|nothing|\?+)$/i

export function isBlank(value: string | null | undefined): boolean {
  if (value == null) return true
  const t = value.trim()
  return t.length === 0 || PLACEHOLDER.test(t)
}

function clean(value: string | null | undefined): string | null {
  return isBlank(value) ? null : value!.trim()
}

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi

/** One path segment that is an identifier rather than a name. */
function isIdSegment(seg: string): boolean {
  if (/^\d+$/.test(seg)) return true
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg)) return true
  if (/^[0-9a-f]{12,}$/i.test(seg)) return true // hex ids, object ids
  if (/^c[a-z0-9]{20,}$/.test(seg)) return true // cuid
  // mixed letters+digits token of 10+ chars (order ids like ORD8F3K2Q9Z1)
  if (seg.length >= 10 && /\d/.test(seg) && /[a-z]/i.test(seg) && /^[a-z0-9_-]+$/i.test(seg))
    return true
  return false
}

function normalisePath(path: string): string {
  const segs = path
    .split('/')
    .filter((s) => s.length > 0)
    .map((s) => {
      let d = s
      try {
        d = decodeURIComponent(s)
      } catch {
        /* keep raw */
      }
      return isIdSegment(d) ? ':id' : d.toLowerCase()
    })
  return '/' + segs.join('/')
}

function uniq<T>(items: T[]): T[] {
  return [...new Set(items)]
}

// ─── URLs and endpoints ─────────────────────────────────────────────────────

const URL_RE = /\bhttps?:\/\/[^\s<>"'`)\]]+/gi
const ASSET_FILE = /\.(?:m?js|cjs|jsx|tsx?|css|map)(?::\d+)*$/i

/** Every web address in the text: host lower-cased, query and fragment dropped, ids collapsed. */
export function extractUrls(text: string): string[] {
  const out: string[] = []
  for (const m of text.matchAll(URL_RE)) {
    const raw = m[0].replace(/[.,;:!?]+$/, '')
    try {
      const u = new URL(raw)
      // A script or style file (a stack line's bundle) is not a page the report is about.
      if (ASSET_FILE.test(u.pathname)) continue
      const path = normalisePath(u.pathname)
      out.push(`${u.protocol}//${u.host.toLowerCase()}${path === '/' ? '' : path}`)
    } catch {
      /* not a URL after all */
    }
  }
  return uniq(out)
}

const METHOD_RE =
  /\b(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(?:https?:\/\/[^\s/]+)?(\/[^\s?#"'`)\],;]*)/g

/**
 * "GET /api/cart/:id" style endpoints. Only where the report names the HTTP
 * method next to the path: a bare page link is a URL, not an endpoint.
 */
export function extractEndpoints(text: string): string[] {
  const out: string[] = []
  for (const m of text.matchAll(METHOD_RE)) {
    out.push(`${m[1]} ${normalisePath(m[2]!.replace(/[.:!]+$/, ''))}`)
  }
  return uniq(out)
}

// ─── error signature ────────────────────────────────────────────────────────

// A quote not glued to a word, so the apostrophes of "can't" and "user's" are not read as quotes.
const QUOTED = /(?<![\w])(["'`])((?:(?!\1).){0,200})\1(?![\w])/g
/** A short identifier (a property or field name) says which error it is and is kept; any other quoted value is data and is masked. */
const quotedValue = (_: string, _q: string, value: string) =>
  /^[A-Za-z_$][\w$]{0,39}$/.test(value) ? `'${value}'` : '<str>'

/** Numbers, ids, hex, quoted data and a closing full stop removed, so two runs of the same failure compare equal. */
export function normaliseMessage(message: string): string {
  return message
    .replace(QUOTED, quotedValue)
    .replace(URL_RE, '<url>')
    .replace(UUID, '<id>')
    .replace(/\b0x[0-9a-f]+\b/gi, '<hex>')
    .replace(/\b[0-9a-f]{12,}\b/gi, '<hex>')
    .replace(/\b(?=[a-z0-9]*\d)(?=[a-z0-9]*[a-z])[a-z0-9]{10,}\b/gi, '<id>')
    .replace(/\d+(?:\.\d+)*/g, '#')
    .replace(/\s+/g, ' ')
    .replace(/[\s.]+$/, '')
    .trim()
    .toLowerCase()
}

const EXCEPTION_RE =
  /(?:^|[\s(:])((?:Uncaught\s+(?:\(in promise\)\s+)?)?(?:[A-Za-z_$][\w$]*\.)*[A-Z][\w$]*(?:Error|Exception)(?::[ \t]*[^\n]{0,300})?)/m
/** Error codes a report quotes verbatim: Chrome/Node ERR_*, Node system errors, Oracle ORA-#####. */
const ERROR_CODE_RE =
  /\b(ERR_[A-Z0-9_]{3,}|ORA-\d{5}|E(?:NOENT|CONNREFUSED|CONNRESET|TIMEDOUT|ACCES|PERM|ADDRINUSE|PIPE|NOTFOUND|HOSTUNREACH))\b/
const HTTP_STATUS_RE =
  /\b(?:HTTP(?:\/[\d.]+)?\s*|status(?:\s*code)?\s*[:=]?\s*|error\s+|return(?:s|ed)?\s+(?:an?\s+)?|got\s+(?:an?\s+)?)?([45]\d\d)\s*(Bad Request|Unauthorized|Forbidden|Not Found|Method Not Allowed|Conflict|Gone|Unprocessable (?:Entity|Content)|Too Many Requests|Internal Server Error|Bad Gateway|Service Unavailable|Gateway Time-?out)?\b/gi

function statusFromMatch(m: RegExpMatchArray): string | null {
  const prefix = m[0].slice(0, m[0].indexOf(m[1]!)).trim()
  // A bare 3-digit number is not a status unless the text says so.
  if (!prefix && !m[2]) return null
  return `http ${m[1]}${m[2] ? ' ' + m[2].toLowerCase().replace(/-/, '') : ''}`
}

/**
 * The first error the report quotes: an exception line, an error code, or an
 * HTTP failure status. Searched in the actual result, then the description,
 * then the steps. Null when the report quotes none.
 */
export function extractErrorSignature(...texts: (string | null)[]): string | null {
  for (const text of texts) {
    if (!text) continue
    const ex = EXCEPTION_RE.exec(text)
    if (ex) return normaliseMessage(ex[1]!.replace(/^Uncaught\s+(?:\(in promise\)\s+)?/i, ''))
    const code = ERROR_CODE_RE.exec(text)
    if (code) return code[1]!.toLowerCase()
    // Every 3-digit number, not only the first: in "POST /api/cart/456 returns 500" the id comes before the status.
    for (const status of text.matchAll(HTTP_STATUS_RE)) {
      const s = statusFromMatch(status)
      if (s) return s
    }
  }
  return null
}

// ─── stack frames ───────────────────────────────────────────────────────────

const JS_FRAME = /^\s*at\s+(?:(.+?)\s+\()?((?:[a-z]+:\/\/)?[^\s()]+?)(?::\d+){1,2}\)?\s*$/i
const JAVA_FRAME = /^\s*at\s+([\w$.<>]+)\(([^():]+)(?::\d+)?\)\s*$/
const PY_FRAME = /^\s*File\s+"([^"]+)",\s+line\s+\d+,\s+in\s+(\S+)/

/** A minified bundle's frames (no function name, or one of 1-2 letters) match every error in the app, so they are not kept. */
const named = (fn: string | undefined) =>
  (fn
    ?.replace(/^(?:async|new)\s+/, '')
    .split('.')
    .pop()?.length ?? 0) > 2

function frameFile(file: string): string {
  let f = file
  try {
    if (/^[a-z]+:\/\//i.test(f)) f = new URL(f).pathname
  } catch {
    /* keep */
  }
  f = f.split(/[?#]/)[0] ?? f
  // bundle hashes: main.3f9a1c2b.js -> main.<hash>.js
  return f.replace(/\.[0-9a-f]{6,}(?=\.[a-z]+$)/i, '.<hash>')
}

/** The top five stack frames quoted anywhere in the report, line and column numbers removed. */
export function extractStackFrames(...texts: (string | null)[]): string[] {
  const out: string[] = []
  for (const text of texts) {
    if (!text) continue
    for (const line of text.split(/\r?\n/)) {
      let frame: string | null = null
      const java = JAVA_FRAME.exec(line)
      const js = java ? null : JS_FRAME.exec(line)
      const py = PY_FRAME.exec(line)
      if (java) frame = `${java[1]} (${java[2]})`
      else if (js) frame = named(js[1]) ? `${js[1]} (${frameFile(js[2]!)})` : null
      else if (py) frame = `${py[2]} (${frameFile(py[1]!)})`
      if (frame) out.push(frame)
    }
    if (out.length) break // frames from one block only
  }
  return uniq(out).slice(0, 5)
}

// ─── steps ──────────────────────────────────────────────────────────────────

/** One normalised line per step: numbering and bullets removed, ids and numbers collapsed. */
export function normaliseSteps(steps: string | null): string[] {
  if (isBlank(steps)) return []
  return steps!
    .split(/\r?\n|(?:^|\s)(?=\d{1,2}[.)]\s)/)
    .map((s) =>
      s
        .replace(/^\s*(?:step\s*)?\d{1,2}\s*[.):-]\s*/i, '')
        .replace(/^\s*[-*•]\s*/, '')
        .trim(),
    )
    .filter((s) => s.length > 0)
    .map(normaliseMessage)
    .filter((s) => s.length > 0)
}

// ─── environment ────────────────────────────────────────────────────────────

/** "Chrome 120.0.6099" -> Chrome + 120.0.6099. A name without a number keeps a null version. */
export function splitBrowser(value: string | null): {
  browser: string | null
  version: string | null
} {
  const v = clean(value)
  if (!v) return { browser: null, version: null }
  const m = /^(.*?)[\s/v]*(\d+(?:\.\d+)*)\s*$/i.exec(v)
  if (m?.[1]?.trim()) return { browser: m[1].trim(), version: m[2] ?? null }
  return { browser: v, version: null }
}

function environmentOf(
  input: BugForTriage,
  report: BugForTriage['testReports'][number] | null,
): Environment {
  const fromBug = splitBrowser(input.browser)
  // A linked execution's browser/device lists are used only when the bug left the field empty,
  // and only when they name exactly one value (several means the bug happened on one of them).
  const single = (v: string | null) => {
    const c = clean(v)
    if (!c) return null
    const parts = c
      .split(/[,;\n]/)
      .map((p) => p.trim())
      .filter(Boolean)
    return parts.length === 1 ? parts[0]! : null
  }
  const fromReport = report ? splitBrowser(single(report.browsers)) : null
  return {
    browser: fromBug.browser ?? fromReport?.browser ?? null,
    browserVersion: fromBug.browser ? fromBug.version : (fromReport?.version ?? null),
    os: clean(input.osName),
    osVersion: clean(input.osVersion),
    device: clean(input.deviceModel) ?? (report ? single(report.devices) : null),
    appVersion: clean(input.appVersion),
    network: clean(input.networkType),
  }
}

// ─── evidence ───────────────────────────────────────────────────────────────

const LOG_EXT = /\.(log|har|txt|json|ndjson|trace|out)$/i

export function evidenceKind(mime: string, name: string): EvidenceKind {
  const m = mime.toLowerCase()
  if (m.startsWith('image/')) return 'image'
  if (m.startsWith('video/')) return 'video'
  if (m === 'text/plain' || m === 'application/json' || LOG_EXT.test(name)) return 'log'
  if (
    m === 'application/pdf' ||
    m === 'text/csv' ||
    m.includes('msword') ||
    m.includes('ms-excel') ||
    m.includes('officedocument')
  )
    return 'document'
  return 'other'
}

// ─── components ─────────────────────────────────────────────────────────────

function componentsOf(feature: string | null, urls: string[], endpoints: string[]): string[] {
  const out: string[] = []
  if (feature) out.push(feature.trim().toLowerCase())
  const paths = [
    ...urls.map((u) => {
      try {
        return new URL(u).pathname
      } catch {
        return ''
      }
    }),
    ...endpoints.map((e) => e.split(' ')[1] ?? ''),
  ]
  for (const p of paths) {
    for (const seg of p.split('/')) {
      if (!seg || seg === ':id' || seg === 'api' || /^v\d+$/.test(seg)) continue
      if (/\.[a-z0-9]+$/i.test(seg)) continue // file names
      out.push(seg)
    }
  }
  return uniq(out)
}

// ─── the whole report ───────────────────────────────────────────────────────

export function contentHashOf(input: BugForTriage): string {
  const payload = {
    // Fixed: the hash detects edits to the report. A rule change bumps NORMALISER_VERSION, which
    // rewrites the profile without marking every analysed report "changed".
    v: 1,
    bug: [
      input.title,
      input.description,
      input.preCondition,
      input.stepsToReproduce,
      input.expectedResult,
      input.actualResult,
      input.reproducibility,
      input.occurrence,
      input.outOf,
      input.videoUrl,
      input.deviceModel,
      input.osName,
      input.osVersion,
      input.browser,
      input.appVersion,
      input.networkType,
      input.featureName,
    ],
    attachments: input.attachments.map((a) => a.fileId).sort(),
    testReports: input.testReports.map((r) => r.id).sort(),
  }
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex')
}

/**
 * `input.attachments` holds finished uploads only (the loader drops incomplete
 * ones) and `input.testReports` is newest first, so [0] is the latest execution.
 */
export function extractFacts(input: BugForTriage): ReportFacts {
  const steps = clean(input.stepsToReproduce)
  const expected = clean(input.expectedResult)
  const actual = clean(input.actualResult)
  const description = clean(input.description)
  const pre = clean(input.preCondition)
  const allText = [input.title, description, pre, steps, expected, actual]
    .filter(Boolean)
    .join('\n')

  const urls = extractUrls(allText)
  const endpoints = extractEndpoints(allText)
  const latest = input.testReports[0] ?? null
  const environment = environmentOf(input, latest)

  const evidence: EvidenceItem[] = input.attachments.map((a) => ({
    fileId: a.fileId,
    kind: evidenceKind(a.mime, a.name),
    mime: a.mime,
    sizeBytes: a.sizeBytes,
    name: a.name,
  }))
  const videoUrl = clean(input.videoUrl)

  const missing: MissingInfoCode[] = []
  if (!steps) missing.push('steps')
  if (!expected) missing.push('expected')
  if (!actual) missing.push('actual')
  if (!environment.browser && !environment.os && !environment.device) missing.push('environment')
  if (evidence.length === 0 && !videoUrl) missing.push('evidence')
  // "Sometimes" without how often it happened tells the triager nothing they can weigh.
  if (input.reproducibility !== 'ALWAYS' && (input.occurrence == null || input.outOf == null))
    missing.push('reproducibility')

  const stepLines = normaliseSteps(steps)
  return {
    bugId: input.id,
    projectId: input.projectId,
    createdAt: input.createdAt,
    version: NORMALISER_VERSION,
    contentHash: contentHashOf(input),
    errorSignature: extractErrorSignature(actual, description, steps, input.title),
    urls,
    endpoints,
    stackFrames: extractStackFrames(actual, description, steps),
    components: componentsOf(clean(input.featureName), urls, endpoints),
    stepsKey: stepLines.length ? stepLines.join('\n') : null,
    environment,
    evidence,
    videoUrl,
    missingInfo: missing,
    testCaseId: latest?.testCaseId ?? null,
    testReportId: latest?.id ?? null,
    duplicateOfId: input.duplicateOfId,
  }
}
