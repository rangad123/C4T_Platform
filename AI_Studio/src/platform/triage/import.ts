/**
 * Importing a bug list (CSV or XLSX) into a Bug Triage project: find the header row, guess which column is which, read the rows into
 * our fields with severity, priority and category turned into our values, and add them (or update the bug with the same external
 * reference). The file is untrusted: size, rows and columns are bounded, text goes through redactText in the store.
 */
import { csvDelimiter, parseCsv, DataSetError } from "../../engine/testdata/dataset.js";
import { readSheet, XlsxReadError } from "../../engine/manual/xlsx-read.js";
import { HttpError } from "../http/http-error.js";
import type { Sql } from "../db/sql.js";
import { contentHash, TriageStore, type BugText } from "./store.js";
import { CATEGORIES, PRIORITIES, SEVERITIES, type Category, type Priority, type Severity } from "./types.js";

export const IMPORT_FIELDS = ["externalRef", "title", "description", "steps", "expected", "actual", "environment", "area", "reporter", "severity", "priority", "category"] as const;
export type ImportField = (typeof IMPORT_FIELDS)[number];
export type Mapping = Record<ImportField, number | null>;

export const IMPORT_MAX_BYTES = 10 * 1024 * 1024;
export const IMPORT_MAX_ROWS = 5000;
export const IMPORT_MAX_COLUMNS = 100;
/** The header is the first of these rows that names at least two known columns. */
const HEADER_SCAN = 10;

/** A header as looked up: case and punctuation dropped, and Jira's "Custom field (Severity)" read as "severity". */
const key = (s: string) =>
    s
        .toLowerCase()
        .replace(/^\s*custom field\s*\((.*)\)\s*$/, "$1")
        .replace(/[^a-z0-9]+/g, " ")
        .trim();

const ALIASES: Record<ImportField, string[]> = {
    externalRef: ["id", "key", "issue key", "bug id", "issue id", "defect id", "ref", "reference"],
    title: ["title", "summary", "subject", "bug title", "issue title", "name"],
    description: ["description", "details", "desc"],
    steps: ["steps", "steps to reproduce", "repro steps", "reproduction steps", "str"],
    expected: ["expected", "expected result", "expected results", "expected behaviour", "expected behavior"],
    actual: ["actual", "actual result", "actual results", "actual behaviour", "actual behavior"],
    environment: ["environment", "env", "browser", "os", "device", "platform", "system info"],
    area: ["component", "components", "component s", "area", "area path", "module", "feature"],
    reporter: ["reporter", "reported by", "created by", "author"],
    severity: ["severity", "sev"],
    priority: ["priority", "prio"],
    // Not "Type" or "Issue Type": a tracker's work-item type (Bug, Story) says nothing about the kind of defect.
    category: ["category", "bug type"],
};
const FIELD_OF = new Map(IMPORT_FIELDS.flatMap((f) => ALIASES[f].map((a) => [a, f] as const)));

const SEVERITY_WORDS: Record<string, Severity> = {
    ...Object.fromEntries(SEVERITIES.map((s) => [s, s])),
    blocker: "critical", highest: "critical", showstopper: "critical", fatal: "critical", urgent: "critical", s1: "critical", sev1: "critical", "sev 1": "critical", "1": "critical",
    major: "high", s2: "high", sev2: "high", "sev 2": "high", "2": "high",
    normal: "medium", moderate: "medium", s3: "medium", sev3: "medium", "sev 3": "medium", "3": "medium",
    minor: "low", trivial: "low", lowest: "low", cosmetic: "low", s4: "low", sev4: "low", "sev 4": "low", "4": "low",
};
const PRIORITY_WORDS: Record<string, Priority> = {
    ...Object.fromEntries(PRIORITIES.map((p) => [p.toLowerCase(), p])),
    blocker: "P0", highest: "P0", critical: "P0", urgent: "P0", immediate: "P0",
    high: "P1", major: "P1",
    medium: "P2", normal: "P2",
    low: "P3", lowest: "P3", minor: "P3", trivial: "P3", p4: "P3", p5: "P3",
    // Azure DevOps numbers its priorities 1 (most urgent) to 4.
    "1": "P0", "2": "P1", "3": "P2", "4": "P3",
};
const CATEGORY_WORDS: Record<string, Category> = {
    ...Object.fromEntries(CATEGORIES.map((c) => [c.replace(/_/g, " "), c])),
    freeze: "app_freeze", hang: "app_freeze", "not responding": "app_freeze",
    bug: "functional", defect: "functional", functionality: "functional", function: "functional",
    visual: "ui", layout: "ui", gui: "ui", "user interface": "ui",
    usability: "ux", "user experience": "ux",
    perf: "performance", slow: "performance", slowness: "performance",
};

export const XLS_REFUSED = "Save it as .xlsx or .csv and try again.";

/** The file's rows as text, first sheet for XLSX. 415 for an old .xls or any other kind of file. */
export function readRows(filename: string, bytes: Uint8Array): string[][] {
    const ext = /\.([a-z0-9]+)$/i.exec(filename.trim())?.[1]?.toLowerCase();
    if (ext === "xls") throw new HttpError(415, XLS_REFUSED);
    if (ext !== "csv" && ext !== "xlsx") throw new HttpError(415, "Import a .csv or .xlsx file.");
    if (bytes.length > IMPORT_MAX_BYTES) throw new HttpError(413, `The file is larger than ${IMPORT_MAX_BYTES / 1024 / 1024} MB. Import a smaller file.`);
    try {
        // A few rows above the header (a title, a blank line) are allowed beyond the row limit; the limit is checked below the header.
        if (ext === "xlsx") return readSheet(bytes, null, { maxRows: IMPORT_MAX_ROWS + HEADER_SCAN });
        const text = decode(bytes);
        // The delimiter comes from the header line, not a title line above it.
        const head = text.split(/\r?\n/, HEADER_SCAN).find((l) => fieldsIn(l.split(csvDelimiter(l))).size >= 2);
        // Blank lines stay rows, so a problem names the row a spreadsheet shows (tableOf skips them).
        return parseCsv(text, head === undefined ? undefined : csvDelimiter(head), { blankRows: true });
    } catch (e) {
        if (e instanceof XlsxReadError || e instanceof DataSetError) throw new HttpError(400, e.message);
        throw e;
    }
}

/** UTF-8, else Windows-1252: Excel's "CSV (Comma delimited)" on Windows, with its curly quotes, dashes and accents. */
function decode(bytes: Uint8Array): string {
    try {
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
        return new TextDecoder("windows-1252").decode(bytes);
    }
}

const fieldsIn = (row: string[]) => new Set(row.map((c) => FIELD_OF.get(key(c))).filter(Boolean));

export interface Table {
    headerAt: number;
    headers: string[];
    body: string[][];
    /** Each body row's row number in the file, as a spreadsheet shows it. */
    lines: number[];
    mapping: Mapping;
}

/** Finds the header row and guesses the mapping: each field takes the first column that names it. */
export function tableOf(rows: string[][]): Table {
    const headerAt = rows.slice(0, HEADER_SCAN).findIndex((r) => fieldsIn(r).size >= 2);
    if (headerAt < 0) throw new HttpError(400, "No header row found in the first 10 rows. The header names the columns, such as Title, Description and Severity.");
    const headers = rows[headerAt]!.map((h) => h.trim());
    if (headers.length > IMPORT_MAX_COLUMNS) throw new HttpError(400, `The file has more than ${IMPORT_MAX_COLUMNS} columns. Remove the extra ones and import again.`);
    const body: string[][] = [];
    const lines: number[] = [];
    rows.slice(headerAt + 1).forEach((r, i) => {
        if (!r.some((c) => c.trim())) return;
        body.push(r);
        lines.push(headerAt + i + 2);
    });
    if (body.length > IMPORT_MAX_ROWS) throw new HttpError(400, `The file has more than ${IMPORT_MAX_ROWS.toLocaleString("en-US")} bugs. Split it and import each part.`);
    const mapping = Object.fromEntries(IMPORT_FIELDS.map((f) => [f, null])) as Mapping;
    headers.forEach((h, i) => {
        const f = FIELD_OF.get(key(h));
        if (f && mapping[f] === null) mapping[f] = i;
    });
    return { headerAt, headers, body, lines, mapping };
}

export interface ImportedBug extends BugText {
    externalRef: string | null;
    severity: Severity | null;
    priority: Priority | null;
    category: Category | null;
}

/**
 * The environment: the mapped column, plus every other column named like one (Browser, OS, Device) that is not mapped to another
 * field, each value then labelled with its column's name.
 */
function environmentOf(row: string[], mapping: Mapping, headers: string[]): string | null {
    const at = mapping.environment;
    if (at === null) return null;
    const used = new Set(Object.values(mapping));
    const cols = [at, ...headers.flatMap((h, i) => (!used.has(i) && FIELD_OF.get(key(h)) === "environment" ? [i] : []))];
    if (cols.length === 1) return (row[at] ?? "").trim() || null;
    const parts = cols.flatMap((i) => ((row[i] ?? "").trim() ? [`${headers[i]!.trim()}: ${row[i]!.trim()}`] : []));
    return parts.join("; ") || null;
}

/** One row in our fields; `problems` gets a line for each value we do not know (left empty). Null when the row has no title. */
export function bugOf(row: string[], mapping: Mapping, line: number, problems: string[], headers: string[] = []): ImportedBug | null {
    const cell = (f: ImportField) => (mapping[f] === null ? "" : (row[mapping[f]!] ?? "").trim());
    const title = cell("title");
    if (!title) return null;
    const known = <T>(f: ImportField, words: Record<string, T>): T | null => {
        const raw = cell(f);
        if (!raw) return null;
        // "2 - High" (Azure DevOps), "P1 - High": the leading word when the whole is unknown.
        // Own keys only: a cell reading "constructor" is not a word we know.
        const at = (k: string) => (Object.hasOwn(words, k) ? words[k] : undefined);
        const v = at(key(raw)) ?? at(key(raw).split(" ")[0]!);
        if (v === undefined) problems.push(`Row ${line}: "${raw.slice(0, 40)}" is not a ${f} we know, so it was left empty.`);
        return v ?? null;
    };
    const text = (f: ImportField) => cell(f) || null;
    return {
        title,
        externalRef: text("externalRef"),
        description: text("description"),
        steps: text("steps"),
        expected: text("expected"),
        actual: text("actual"),
        environment: environmentOf(row, mapping, headers),
        area: text("area"),
        reporter: text("reporter"),
        severity: known("severity", SEVERITY_WORDS),
        priority: known("priority", PRIORITY_WORDS),
        category: known("category", CATEGORY_WORDS),
    };
}

/** Problems are capped so a bad file cannot make a huge answer. */
const MAX_PROBLEMS = 50;
const capped = (problems: string[]) => (problems.length > MAX_PROBLEMS ? [...problems.slice(0, MAX_PROBLEMS), `And ${problems.length - MAX_PROBLEMS} more.`] : problems);

export function previewImport(filename: string, bytes: Uint8Array) {
    const t = tableOf(readRows(filename, bytes));
    const problems: string[] = [];
    if (t.mapping.title === null) problems.push("No column looks like the bug title. Choose which column holds it.");
    const sample = t.body
        .slice(0, 5)
        .map((r) => ({ ...Object.fromEntries(IMPORT_FIELDS.map((f) => [f, t.mapping[f] === null ? "" : (r[t.mapping[f]!] ?? "").trim()])), environment: environmentOf(r, t.mapping, t.headers) ?? "" }) as Record<ImportField, string>);
    return { headers: t.headers, mapping: t.mapping, sample, total: t.body.length, problems };
}

/**
 * Adds the rows, or updates the bug with the same external reference. Rows without a title are skipped, and so are rows without an
 * external reference whose text matches a bug already in the project word for word (the same file imported again).
 */
export async function commitImport(sql: Sql, projectId: string, filename: string, bytes: Uint8Array, mapping: Mapping, actorId: string | null) {
    const t = tableOf(readRows(filename, bytes));
    for (const f of IMPORT_FIELDS) {
        const i = mapping[f];
        if (i !== null && (i < 0 || i >= t.headers.length)) throw new HttpError(400, `The ${f} column is not one of the file's columns.`);
    }
    if (mapping.title === null) throw new HttpError(400, "Choose which column holds the bug title.");
    const problems: string[] = [];
    let added = 0;
    let updated = 0;
    let skipped = 0;
    let sameText = 0;
    // One transaction: a row that fails part-way leaves nothing behind, so a retry cannot add the earlier rows twice.
    await sql.tx(async (tx) => {
    const store = new TriageStore(tx);
    const hashes = new Set((await tx.all<{ h: string }>("SELECT content_hash AS h FROM triage_bugs WHERE project_id = ?", projectId)).map((r) => r.h));
    for (const [i, row] of t.body.entries()) {
        const bug = bugOf(row, mapping, t.lines[i]!, problems, t.headers);
        if (!bug) {
            // Said, so the person knows which rows are not in the project.
            problems.push(`Row ${t.lines[i]}: no title, so it was skipped.`);
            skipped++;
            continue;
        }
        const existing = bug.externalRef ? await store.byExternalRef(projectId, bug.externalRef) : undefined;
        if (!existing) {
            const hash = contentHash(store.cleanText(bug));
            if (!bug.externalRef && hashes.has(hash)) {
                skipped++;
                sameText++;
                continue;
            }
            hashes.add(hash);
            await store.create(projectId, bug, "import", actorId, tx);
            added++;
            continue;
        }
        const id = existing.id as string;
        const { externalRef: _ref, severity, priority, category, ...text } = bug;
        // The file's values replace the stored ones; a value the file leaves empty (or has no column for) keeps what the bug has.
        let changed = (await store.updateText(projectId, id, Object.fromEntries(Object.entries(text).filter(([, v]) => v !== null)) as typeof text)).length > 0;
        for (const [col, v] of Object.entries({ severity, priority, category })) {
            // Only a value the sheet changed replaces the bug's: re-importing the same file keeps people's triage decisions.
            if (v && v !== existing[`filed_${col}`]) changed = (await tx.run(`UPDATE triage_bugs SET ${col} = ?, filed_${col} = ?, updated_at = ? WHERE id = ?`, v, v, new Date().toISOString(), id), true);
        }
        if (changed) updated++;
        else skipped++;
    }
    });
    if (sameText) problems.unshift(`${sameText} ${sameText === 1 ? "row has" : "rows have"} no bug ID and the same text as a bug already here, so ${sameText === 1 ? "it was" : "they were"} skipped.`);
    return { added, updated, skipped, problems: capped(problems) };
}
