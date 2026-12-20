import { parse as parseJsonAst, type AnyNode } from '@humanwhocodes/momoa';
import YAML, { LineCounter, isAlias, isMap, isScalar, isSeq, type Document, type Node as YamlNode } from 'yaml';
import { po as gettextPo } from 'gettext-parser';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { parse as parseCsv } from 'csv-parse/sync';
import { pluralIndexCategories } from './po-plural.ts';

export type ResourceFormat = 'json' | 'arb' | 'po' | 'xliff' | 'yaml' | 'csv';
export interface ParseProblem {
  kind: 'syntax' | 'duplicate-key' | 'unsafe';
  message: string;
  line?: number;
  key?: string;
}
export interface Entry {
  key: string;
  value: string;
  line?: number;
  context?: string;
  pluralCategory?: Intl.LDMLPluralRule;
  meta?: Record<string, unknown>;
}
export interface ResourceFile {
  path: string;
  format: ResourceFormat;
  /** Canonical BCP 47 tag when valid, otherwise the raw value. */
  locale?: string;
  /** Locale exactly as written in the file or path. */
  localeRaw?: string;
  entries: Entry[];
  problems: ParseProblem[];
}

/** Input cap for every format (characters). Locale files are never this large. */
export const MAX_INPUT_CHARS = 10 * 1024 * 1024;
const MAX_YAML_ALIASES = 10;
const PLURAL_CATS = ['zero', 'one', 'two', 'few', 'many', 'other'];
/** A developer/translator note marking text as deliberately untranslated (PO comments/flags, ARB descriptions). */
const NO_TRANSLATE_NOTE = /\b(?:do\s+not|don['’]t|never|not\s+to)\s+(?:be\s+)?translated?\b|\bno[-_ ]?translat(?:e|ion)\b|\buntranslatable\b/i;

const EXT: Record<string, ResourceFormat> = { json: 'json', arb: 'arb', po: 'po', pot: 'po', xlf: 'xliff', xliff: 'xliff', yml: 'yaml', yaml: 'yaml', csv: 'csv' };
export function formatFromPath(path: string): ResourceFormat | undefined {
  return EXT[path.split('.').pop()!.toLowerCase()];
}

/* ------------------------------------------------------------ locales */
const LANG_NAMES = new Intl.DisplayNames('en', { type: 'language', fallback: 'none' });

export function canonicalLocale(raw: string): string | undefined {
  try { return Intl.getCanonicalLocales(raw.replaceAll('_', '-'))[0]; } catch { return undefined; }
}
/** Structurally valid BCP 47 and a language CLDR knows (rejects `app`, `lc`, `common`). */
export function isKnownLocale(raw: string): boolean {
  const c = canonicalLocale(raw);
  if (!c) return false;
  try { return LANG_NAMES.of(new Intl.Locale(c).language) !== undefined; } catch { return false; }
}
/** Primary language subtag of a locale, or undefined when it is not a valid tag. */
export function langOf(locale: string | undefined): string | undefined {
  try { return locale ? new Intl.Locale(locale).language : undefined; } catch { return undefined; }
}
const looksLikeLocale = (s: string) => /^(?:[a-z]{2}|[a-z]{3}(?=[-_]))(?:[-_][a-z0-9]{2,8})*$/i.test(s) && isKnownLocale(s);
/**
 * A bare 3-letter code (`fil`, `haw`) counts only as the file name itself, and only when the runtime
 * has CLDR locale data for it: `app`, `api`, `cli`, `src`, `min`, `bin` are not (`src`/`min` are ISO
 * languages, but without locale data). Directory names keep the stricter rule above.
 */
const looksLikeLocaleFile = (s: string) => looksLikeLocale(s) || (/^[a-z]{3}$/i.test(s) && Intl.DateTimeFormat.supportedLocalesOf(s)[0] === s.toLowerCase());

/** `de.json`, `messages.de.json`, `app_pt_BR.arb`, `locales/fr/common.json`, `de/LC_MESSAGES/x.po`. */
export function localeFromPath(path: string): string | undefined {
  const parts = path.replaceAll('\\', '/').split('/');
  const stem = parts.pop()!.replace(/\.[^.]+$/, '');
  return [stem, stem.split('.').pop()!, stem.slice(stem.indexOf('_') + 1)].find(looksLikeLocaleFile) ?? parts.reverse().find(looksLikeLocale);
}

function setLocale(file: ResourceFile, raw: string | undefined) {
  if (!raw) return;
  file.localeRaw = raw;
  file.locale = canonicalLocale(raw) ?? raw;
}

/* --------------------------------------------------------------- API */
/**
 * Parses one resource file. Monolingual formats return one file; bilingual PO/XLIFF return
 * `[source, target]`; CSV returns one file per locale column. Never throws on bad input:
 * syntax errors, duplicates and unsafe constructs become `problems` (on every returned file).
 */
export function parseResource(path: string, text: string, opts: { format?: ResourceFormat; locale?: string } = {}): ResourceFile[] {
  const files = parseAny(path, text, opts.format);
  // An explicit locale wins over in-file and path detection (CSV columns name their own locales).
  if (opts.locale && files[0].format !== 'csv') setLocale(files[files.length - 1], opts.locale);
  return files;
}

function parseAny(path: string, text: string, explicitFormat: ResourceFormat | undefined): ResourceFile[] {
  const format = explicitFormat ?? formatFromPath(path);
  const file: ResourceFile = { path, format: format ?? 'json', entries: [], problems: [] };
  setLocale(file, localeFromPath(path));
  if (!format) return [{ ...file, problems: [{ kind: 'syntax', message: `Unknown resource format for ${path}` }] }];
  if (text.length > MAX_INPUT_CHARS) return [{ ...file, problems: [{ kind: 'unsafe', message: `Input exceeds ${MAX_INPUT_CHARS} characters; not parsed` }] }];
  text = text.replace(/^\uFEFF/, '');
  try {
    switch (format) {
      case 'json': case 'arb': parseJson(file, text); return [file];
      case 'yaml': parseYaml(file, text); return [file];
      case 'po': return parsePo(file, text);
      case 'xliff': return parseXliff(file, text);
      case 'csv': return parseCsvFile(file, text);
    }
  } catch (e) {
    // Last-resort guard: a library bug must not escape the public API.
    file.problems.push({ kind: 'syntax', message: `Parser failure: ${(e as Error).message}` });
    return [file];
  }
}

/* -------------------------------------------------------------- JSON */
const I18NEXT_PLURAL = /^(.+?)_(ordinal_)?(zero|one|two|few|many|other)$/;

function parseJson(file: ResourceFile, text: string) {
  const arb = file.format === 'arb';
  let doc;
  try { doc = parseJsonAst(text, { mode: 'json' }); } catch (e) {
    file.problems.push({ kind: 'syntax', message: (e as Error).message, line: (e as { line?: number }).line });
    return;
  }
  if (doc.body.type !== 'Object') { file.problems.push({ kind: 'syntax', message: 'Root must be a JSON object', line: 1 }); return; }
  const seen = new Map<string, number>(); // leaf key (+plural) → first line; Map so `__proto__` is an ordinary key
  const arbMeta = new Map<string, string[]>();
  const arbNoTranslate = new Set<string>();

  const addLeaf = (key: string, value: string, line: number, dupReported: boolean) => {
    let entry: Entry = { key, value, line };
    const m = !arb && I18NEXT_PLURAL.exec(key);
    if (m) entry = { key: m[2] ? `${m[1]}_ordinal` : m[1], value, line, pluralCategory: m[3] as Intl.LDMLPluralRule, meta: m[2] ? { pluralType: 'ordinal' } : undefined };
    const first = seen.get(key);
    if (first !== undefined && !dupReported) file.problems.push({ kind: 'duplicate-key', key, line, message: `Duplicate key "${key}" (first defined at line ${first})` });
    else if (first === undefined) seen.set(key, line);
    file.entries.push(entry);
  };

  const walk = (node: AnyNode, prefix: string, dupReported: boolean) => {
    const children: [string, AnyNode, number][] = node.type === 'Object'
      ? node.members.map((m) => [(m.name as { value: string }).value, m.value, m.name.loc.start.line])
      : node.type === 'Array' ? node.elements.map((el, i) => [String(i), el.value, el.loc.start.line]) : [];
    const names = new Set<string>();
    for (const [name, value, line] of children) {
      if (arb && !prefix && name.startsWith('@')) {
        if (name === '@@locale' && value.type === 'String') setLocale(file, value.value);
        else if (!name.startsWith('@@') && value.type === 'Object') {
          const ph = value.members.find((m) => (m.name as { value: string }).value === 'placeholders');
          if (ph?.value.type === 'Object') arbMeta.set(name.slice(1), ph.value.members.map((m) => (m.name as { value: string }).value));
          const desc = value.members.find((m) => (m.name as { value: string }).value === 'description')?.value;
          if (desc?.type === 'String' && NO_TRANSLATE_NOTE.test(desc.value)) arbNoTranslate.add(name.slice(1));
        }
        continue;
      }
      const key = prefix ? `${prefix}.${name}` : name;
      let dup = dupReported;
      if (names.has(name) && !dupReported) {
        file.problems.push({ kind: 'duplicate-key', key, line, message: `Duplicate key "${key}" (JSON.parse would silently keep only the last one)` });
        dup = true;
      }
      names.add(name);
      if (value.type === 'Object' || value.type === 'Array') walk(value, key, dup);
      else if (value.type === 'String') addLeaf(key, value.value, line, dup);
      else file.problems.push({ kind: 'syntax', key, line, message: `Expected a string value for "${key}", got ${value.type}` });
    }
  };
  walk(doc.body, '', false);
  for (const e of file.entries) {
    const ph = arbMeta.get(e.key);
    if (ph) e.meta = { ...e.meta, placeholders: ph };
    if (arbNoTranslate.has(e.key)) e.meta = { ...e.meta, noTranslate: true };
  }
}

/* -------------------------------------------------------------- YAML */
export const YAML_OPTIONS = { uniqueKeys: true, maxAliasCount: MAX_YAML_ALIASES, schema: 'core', merge: false, prettyErrors: true } as const;

/**
 * Single top-level key that is a locale (`en:`), as in Rails i18n. A wrong 2-letter code (`jp:`)
 * still counts as the root when the file path names a known locale, so one bad code yields one
 * locale-invalid finding instead of every key reported missing + extra.
 */
export function railsRootLocale(doc: Document, pathLocale?: string): string | undefined {
  const root = doc.contents;
  if (!isMap(root) || root.items.length !== 1 || !isMap(root.items[0].value)) return undefined;
  const k = root.items[0].key;
  if (!isScalar(k) || typeof k.value !== 'string') return undefined;
  return looksLikeLocale(k.value) || (pathLocale && /^[a-z]{2}$/i.test(k.value)) ? k.value : undefined;
}

function parseYaml(file: ResourceFile, text: string) {
  const lc = new LineCounter();
  const doc = YAML.parseDocument(text, { ...YAML_OPTIONS, lineCounter: lc });
  for (const e of doc.errors) file.problems.push({ kind: e.code === 'DUPLICATE_KEY' ? 'duplicate-key' : 'syntax', message: e.message.split('\n')[0], line: e.linePos?.[0].line });
  for (const w of doc.warnings) file.problems.push({ kind: 'syntax', message: w.message.split('\n')[0], line: w.linePos?.[0].line });
  if (doc.errors.some((e) => e.code !== 'DUPLICATE_KEY')) return;
  try { doc.toJS({ maxAliasCount: MAX_YAML_ALIASES }); } catch (e) {
    file.problems.push({ kind: 'unsafe', message: `Rejected: ${(e as Error).message}` });
    return;
  }
  const lineOf = (n: YamlNode | null | undefined) => (n?.range ? lc.linePos(n.range[0]).line : undefined);
  const rails = railsRootLocale(doc, file.locale);
  if (rails && (isKnownLocale(rails) || !file.locale)) setLocale(file, rails);
  else if (rails) file.localeRaw = rails; // keep the path locale; validator flags the bad root code

  const walk = (node: unknown, prefix: string, depth: number): void => {
    if (depth > 50) { file.problems.push({ kind: 'unsafe', message: `Nesting deeper than 50 at "${prefix}"` }); return; }
    if (isAlias(node)) return walk(node.resolve(doc), prefix, depth + 1);
    if (isMap(node)) {
      const keys = node.items.map((p) => (isScalar(p.key) ? String(p.key.value) : String(p.key)));
      // Rails nested plurals: { one: ..., other: ... }
      const plural = keys.includes('other') && keys.every((k) => PLURAL_CATS.includes(k));
      node.items.forEach((pair, i) => {
        const key = prefix ? `${prefix}.${keys[i]}` : keys[i];
        const v = isAlias(pair.value) ? pair.value.resolve(doc) : pair.value;
        if (plural && isScalar(v) && v.value != null) file.entries.push({ key: prefix, value: String(v.value), line: lineOf(pair.key as YamlNode), pluralCategory: keys[i] as Intl.LDMLPluralRule });
        else walk(v, key, depth + 1);
      });
    } else if (isSeq(node)) node.items.forEach((item, i) => walk(item, `${prefix}.${i}`, depth + 1));
    else if (isScalar(node) && node.value != null) file.entries.push({ key: prefix, value: String(node.value), line: lineOf(node) });
  };
  const root = doc.contents;
  walk(rails && isMap(root) ? root.items[0].value : root, '', 0);
}

/* ---------------------------------------------------------------- PO */
interface PoItem { msgctxt?: string; msgid: string; msgid_plural?: string; msgstr: string[]; comments?: { flag?: string; extracted?: string; translator?: string } }

function parsePo(target: ResourceFile, text: string): ResourceFile[] {
  const source: ResourceFile = { path: target.path, format: 'po', entries: [], problems: target.problems };
  const lines = text.split(/\r?\n/);
  // Parse each entry on its own: gettext-parser keeps no line numbers and folds duplicates, so this
  // is how we get both. An entry ends at a blank line, or where a comment/msgctxt/msgid follows its msgstr.
  const blocks: { start: number; text: string }[] = [];
  for (let i = 0; i < lines.length;) {
    if (!lines[i].trim()) { i++; continue; }
    const start = i;
    let afterMsgstr = false;
    for (; i < lines.length && lines[i].trim(); i++) {
      const l = lines[i].trimStart();
      if (afterMsgstr && /^(?:#|msgctxt\b|msgid\b)/.test(l)) break;
      if (/^msgstr\b/.test(l)) afterMsgstr = true;
    }
    blocks.push({ start: start + 1, text: lines.slice(start, i).join('\n') });
  }
  const seen = new Map<string, number>();
  let headers: Record<string, string> | undefined;
  const items: { item: PoItem; line: number }[] = [];
  for (const b of blocks) {
    try { gettextPo.parse(b.text, { validation: true }); } catch (e) {
      const ln = (e as { lineNumber?: number }).lineNumber;
      // Only lexer errors carry a line number; duplicate/plural-count "validation" errors are ours to report.
      if (ln !== undefined) { target.problems.push({ kind: 'syntax', message: (e as Error).message, line: b.start + ln - 1 }); continue; }
    }
    const table = gettextPo.parse(b.text, { validation: false });
    const msgidLine = b.text.split('\n').findIndex((l) => /^msgid\s/.test(l));
    const line = b.start + Math.max(0, msgidLine);
    for (const ctx of Object.keys(table.translations)) {
      for (const id of Object.keys(table.translations[ctx])) {
        const item = table.translations[ctx][id] as unknown as PoItem;
        if (!ctx && !id) { headers ??= table.headers as Record<string, string>; continue; }
        const key = ctx ? `${ctx}\u0004${id}` : id;
        const first = seen.get(key);
        if (first !== undefined) target.problems.push({ kind: 'duplicate-key', key, line, message: `Duplicate msgid "${id}"${ctx ? ` in context "${ctx}"` : ''} (first at line ${first})` });
        else seen.set(key, line);
        if (!item.msgstr?.length) target.problems.push({ kind: 'syntax', key, line, message: `Entry "${id}" has no msgstr` });
        items.push({ item, line });
      }
    }
  }
  setLocale(target, headers?.Language || target.localeRaw);
  const pf = headers?.['Plural-Forms'] ?? '';
  const nplurals = Number(/nplurals\s*=\s*(\d+)/.exec(pf)?.[1] ?? 0);
  const expr = /plural\s*=\s*([^;]+)/.exec(pf)?.[1];
  let cats: (Intl.LDMLPluralRule | undefined)[] = [];
  const hasPlural = items.some((x) => x.item.msgid_plural !== undefined);
  if (hasPlural && target.locale) {
    try { cats = pluralIndexCategories(target.locale, nplurals || new Intl.PluralRules(target.locale).resolvedOptions().pluralCategories.length, expr); } catch { /* unknown locale: categories stay unset */ }
    if (!nplurals) target.problems.push({ kind: 'syntax', message: 'Plural entries but no Plural-Forms header; assumed CLDR category order' });
  }
  for (const { item, line } of items) {
    const key = item.msgctxt ? `${item.msgctxt}\u0004${item.msgid}` : item.msgid;
    const base = { key, line, context: item.msgctxt || undefined };
    const fuzzy = /\bfuzzy\b/.test(item.comments?.flag ?? '');
    const noTranslate = NO_TRANSLATE_NOTE.test([item.comments?.flag, item.comments?.extracted, item.comments?.translator].join('\n'));
    const meta = fuzzy || noTranslate ? { ...(fuzzy && { fuzzy }), ...(noTranslate && { noTranslate }) } : undefined;
    if (item.msgid_plural === undefined) {
      source.entries.push({ ...base, value: item.msgid });
      target.entries.push({ ...base, value: item.msgstr?.[0] ?? '', meta });
    } else {
      source.entries.push({ ...base, value: item.msgid, pluralCategory: 'one' }, { ...base, value: item.msgid_plural, pluralCategory: 'other' });
      (item.msgstr ?? []).forEach((v, i) => target.entries.push({ ...base, value: v, pluralCategory: cats[i], meta: { ...meta, pluralIndex: i } }));
    }
  }
  return [source, target];
}

/* ------------------------------------------------------------- XLIFF */
const XML_ARRAYS = new Set(['file', 'group', 'trans-unit', 'unit', 'segment']);
/** Rejects any DTD before parsing: XLIFF never needs one, and it is the XXE / entity-bomb vector. */
export function hardenedXmlParse(text: string): { doc?: Record<string, unknown>; problem?: ParseProblem } {
  if (/<!\s*(DOCTYPE|ENTITY)/i.test(text)) return { problem: { kind: 'unsafe', message: 'DOCTYPE/ENTITY declarations are not allowed (XXE / entity expansion)', line: text.slice(0, text.search(/<!\s*(DOCTYPE|ENTITY)/i)).split('\n').length } };
  const v = XMLValidator.validate(text);
  if (v !== true) return { problem: { kind: 'syntax', message: v.err.msg, line: v.err.line } };
  const parser = new XMLParser({
    ignoreAttributes: false, attributeNamePrefix: '@_', parseTagValue: false, parseAttributeValue: false, trimValues: false,
    stopNodes: ['*.source', '*.target'], // keep inline markup (<x/>, <g>, <ph>) and entities exactly as written
    captureMetaData: true, isArray: (name) => XML_ARRAYS.has(name),
    processEntities: { enabled: true, maxEntitySize: 10_000, maxExpansionDepth: 20, maxTotalExpansions: 1_000, maxExpandedLength: 100_000, maxEntityCount: 100 },
    htmlEntities: false,
  });
  return { doc: parser.parse(text) };
}

type XNode = Record<string, unknown>;
const xtext = (v: unknown): string | undefined => (v === undefined ? undefined : typeof v === 'string' ? v : String((v as XNode)['#text'] ?? ''));

function parseXliff(target: ResourceFile, text: string): ResourceFile[] {
  const source: ResourceFile = { path: target.path, format: 'xliff', entries: [], problems: target.problems };
  const { doc, problem } = hardenedXmlParse(text);
  if (problem) { target.problems.push(problem); return [source, target]; }
  const root = doc!.xliff as XNode | undefined;
  if (!root) { target.problems.push({ kind: 'syntax', message: 'Missing <xliff> root element', line: 1 }); return [source, target]; }
  const v2 = String(root['@_version'] ?? '').startsWith('2');
  const files = (root.file as XNode[] | undefined) ?? [];
  setLocale(source, String((v2 ? root['@_srcLang'] : files[0]?.['@_source-language']) ?? '') || undefined);
  setLocale(target, String((v2 ? root['@_trgLang'] : files[0]?.['@_target-language']) ?? '') || target.localeRaw);
  const sym = XMLParser.getMetaDataSymbol() as unknown as string;
  const lineStarts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') lineStarts.push(i + 1);
  const lineAt = (idx: number | undefined) => {
    if (idx === undefined) return undefined;
    let lo = 0, hi = lineStarts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (lineStarts[mid] <= idx) lo = mid; else hi = mid - 1; }
    return lo + 1;
  };
  const seen = new Map<string, number>();
  // translate="no" on a unit, group or file is inherited unless a descendant says "yes".
  const collect = (node: XNode, prefix: string, depth: number, inheritedNo = false) => {
    if (depth > 50) return;
    const noHere = node['@_translate'] === undefined ? inheritedNo : node['@_translate'] === 'no';
    for (const unit of [...((node['trans-unit'] as XNode[]) ?? []), ...((node.unit as XNode[]) ?? [])]) {
      const id = String(unit['@_id'] ?? '');
      const line = lineAt((unit[sym] as { startIndex?: number } | undefined)?.startIndex);
      const key = prefix + id;
      if (!id) { target.problems.push({ kind: 'syntax', line, message: 'Translation unit without id' }); continue; }
      const first = seen.get(key);
      if (first !== undefined) target.problems.push({ kind: 'duplicate-key', key, line, message: `Duplicate unit id "${id}" (first at line ${first})` });
      else seen.set(key, line ?? 0);
      const segs = v2 ? ((unit.segment as XNode[]) ?? []) : [unit];
      const src = segs.map((s) => xtext(s.source) ?? '').join('');
      const tgtParts = segs.map((s) => xtext(s.target));
      const notes = [unit.note, (unit.notes as XNode | undefined)?.note].flat().map(xtext).join('\n');
      const noTranslate = (unit['@_translate'] === undefined ? noHere : unit['@_translate'] === 'no') || NO_TRANSLATE_NOTE.test(notes);
      source.entries.push({ key, value: src, line });
      if (tgtParts.some((t) => t !== undefined)) target.entries.push({ key, value: tgtParts.map((t) => t ?? '').join(''), line, meta: { source: src, ...(noTranslate && { noTranslate }) } });
    }
    for (const g of (node.group as XNode[]) ?? []) collect(g, prefix, depth + 1, noHere);
    if (node.body) collect(node.body as XNode, prefix, depth + 1, noHere);
  };
  files.forEach((f, i) => collect(f, files.length > 1 ? `${f['@_original'] ?? f['@_id'] ?? i}/` : '', 0));
  return [source, target];
}

/* --------------------------------------------------------------- CSV */
function parseCsvFile(file: ResourceFile, text: string): ResourceFile[] {
  const problems = file.problems;
  const rows = parseCsv(text, {
    bom: true, info: true, skip_empty_lines: true, skip_records_with_error: true,
    on_skip: (err) => { if (err) problems.push({ kind: 'syntax', message: err.message, line: (err as { lines?: number }).lines }); },
  }) as unknown as { record: string[]; info: { lines: number } }[];
  if (!rows.length) return [file];
  const header = rows[0].record;
  if (header[0]?.trim().toLowerCase() !== 'key' || header.length < 2) {
    problems.push({ kind: 'syntax', line: 1, message: 'CSV header must be: key,<locale1>,<locale2>,...' });
    return [file];
  }
  const out = header.slice(1).map((loc) => {
    const f: ResourceFile = { path: file.path, format: 'csv', entries: [], problems };
    setLocale(f, loc.trim());
    return f;
  });
  const seen = new Map<string, number>();
  for (const { record, info } of rows.slice(1)) {
    const key = record[0];
    const first = seen.get(key);
    if (first !== undefined) { problems.push({ kind: 'duplicate-key', key, line: info.lines, message: `Duplicate key row "${key}" (first at line ${first})` }); continue; }
    seen.set(key, info.lines);
    out.forEach((f, i) => f.entries.push({ key, value: record[i + 1] ?? '', line: info.lines }));
  }
  return out;
}
