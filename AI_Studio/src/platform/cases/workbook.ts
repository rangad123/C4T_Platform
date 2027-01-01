/**
 * The Test Case Generation outcome as a workbook (.xlsx) to download (SPEC R7 and R9).
 *
 * Exactly three sheets, in this order:
 *   - "Test cases": ID, Title, Type, Priority, Page, Preconditions, Steps, Expected result, Requirement, Test data, Check (one row per case);
 *   - "Pages": Page, Address, Purpose (one row per page; Page is the page's path, the key the other sheets use);
 *   - "Tree": Node, Parent, Page (one row per tree node).
 * A code project's Import reads the "Test cases" sheet back (src/engine/manual/xlsx-read.ts), so the headers are part of the contract.
 *
 * The Requirement cell names each cited requirement with its title, one per line (`REQ-1: Reset the password`): the Import links a case
 * only to a requirement of that reference and title, since another project numbers its requirements its own way. Earlier versions wrote
 * the references alone (`REQ-1, REQ-2`); the Import still reads those, by reference.
 *
 * Steps are written for every case (sheet item 32), one per line as `n. action => expected` (read back by src/engine/manual/workbook-import.ts
 * stepsFromCell), or the action alone when it has no expected result. Preconditions and expected results are one per line. Test data is
 * one value per line as `Kind: field = value`, a value that cannot be known written as MISSING (sheet item 31); Check is what the check
 * after generation flagged (cases/outcome.ts caseFlags) and the case it may be the same as. The Import reads neither of the last two. Rows
 * are in the order of their numbers, so TC-003-2 is next to TC-003.
 *
 * Safety comes from the writer (src/shared/xlsx.ts `buildXlsx`): every cell is an inline string, so a value that starts with
 * = + - @ is shown as typed and never runs as a formula; text is XML-escaped, characters XML cannot carry are dropped and a cell longer
 * than Excel's limit is cut. No prefix is added, so an imported title is exactly the title that was written. Here, the Tree keeps its
 * integrity (a Parent that is not another Node is written empty, a Page that is not a row of Pages is written empty) and no sheet goes
 * past Excel's row limit. Past the Import's 5,000 rows every case is still written, and a line under the last one says how many more
 * there are than the Import takes.
 */
import type { ManualCase } from "../../engine/manual/cases.js";
import { byNumber, maybeSameLine, type CaseOutcome, type CaseOutcomeCase } from "./outcome-types.js";
import { buildXlsx, type XlsxSheet } from "../../shared/xlsx.js";
import { REF_PATTERN, refKey } from "./requirement-store.js";
// The most test case rows a code project's Import reads: the reader's own limit, so the note below and the Import never disagree.
import { XLSX_MAX_ROWS as CASE_IMPORT_MAX_ROWS } from "../../engine/manual/xlsx-read.js";

export const CASE_WORKBOOK_SHEETS = ["Test cases", "Pages", "Tree"] as const;
export const CASE_WORKBOOK_HEADERS = {
    "Test cases": ["ID", "Title", "Type", "Priority", "Page", "Preconditions", "Steps", "Expected result", "Requirement", "Test data", "Check"],
    Pages: ["Page", "Address", "Purpose"],
    Tree: ["Node", "Parent", "Page"],
} as const;

/** Excel holds at most 1 048 576 rows in a sheet, the header included. */
const ROW_MAX = 1_048_576;

const n = (x: number) => x.toLocaleString("en-US");
/**
 * The line under the last test case when there are more than the Import reads: the workbook still has them all, and says so. It sits in
 * the ID column with the other cells empty, so an Import never takes it for a test case.
 */
export const tooManyCasesNote = (total: number): string =>
    `Note: this workbook has ${n(total)} test cases, ${n(total - CASE_IMPORT_MAX_ROWS)} more than a code project's Import takes (${n(CASE_IMPORT_MAX_ROWS)}). Before you import it, delete this line and ${n(total - CASE_IMPORT_MAX_ROWS)} test case rows, and import those in a second workbook.`;

const oneLine = (s: string) => s.replace(/\s*[\r\n]+\s*/g, " ").trim();
const lines = (xs: readonly string[]) => xs.map(oneLine).filter(Boolean).join("\n");
const word = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export const MISSING_VALUE = "MISSING (not known, fill in before running)";
/** An empty value on purpose (an empty required field), said so a reader does not take it for a gap. */
export const EMPTY_VALUE = "(empty)";

function stepsCell(c: CaseOutcomeCase): string {
    return c.steps
        .map((s) => {
            const action = oneLine(s.action);
            const expected = oneLine(s.expected);
            return expected ? `${action} => ${expected}` : action;
        })
        .filter(Boolean)
        .map((line, i) => `${i + 1}. ${line}`)
        .join("\n");
}

/** A case's test data, one value per line as `Kind: field = value` (the workbook's Test data cell; a script's description, scripts.ts). */
export const dataLines = (data: CaseOutcomeCase["testData"]): string[] => (data ?? []).map((d) => `${word(d.kind)}: ${oneLine(d.field)} = ${d.missing ? MISSING_VALUE : oneLine(d.value) || EMPTY_VALUE}`);
const dataCell = (c: CaseOutcomeCase): string => dataLines(c.testData).join("\n");

/**
 * The requirements a Requirement cell names: `REF: title` lines (this version's workbook) or references alone, one or comma-separated
 * (earlier versions; `title` is then ""). Free text names none.
 */
export function requirementsInCell(cell: string): Array<{ ref: string; title: string }> {
    const out: Array<{ ref: string; title: string }> = [];
    for (const line of cell.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
        const m = /^([^\s:,;]+)\s*:\s*(.+)$/.exec(line);
        if (m && REF_PATTERN.test(m[1]!)) out.push({ ref: m[1]!, title: m[2]!.trim() });
        else {
            const refs = line.split(/\s*[,;]\s*/).filter(Boolean);
            if (refs.every((r) => REF_PATTERN.test(r))) out.push(...refs.map((ref) => ({ ref, title: "" })));
        }
    }
    return out;
}

/** A case's cited references (`REQ-1, REQ-2`) as the Requirement cell, each with its title from `titles` (by refKey). Free text stays. */
export function requirementCell(requirement: string, titles: ReadonlyMap<string, string>): string {
    const named = requirementsInCell(requirement);
    if (!named.some((n) => titles.has(refKey(n.ref)))) return requirement;
    return named.map(({ ref }) => (titles.has(refKey(ref)) ? `${ref}: ${oneLine(titles.get(refKey(ref))!)}` : ref)).join("\n");
}

function sheet(name: (typeof CASE_WORKBOOK_SHEETS)[number], rows: string[][], widths: number[]): XlsxSheet {
    return { name, rows: [[...CASE_WORKBOOK_HEADERS[name]], ...rows.slice(0, ROW_MAX - 1)], header: true, wrap: true, widths };
}

/** The outcome as the three-sheet .xlsx of SPEC R9. `titles`: the project's requirement titles by refKey, for the Requirement cell. */
export function buildCaseWorkbook(o: CaseOutcome, titles: ReadonlyMap<string, string> = new Map()): Uint8Array {
    const here = new Set(o.cases.map((c) => c.id));
    // One run's workbook can name a case that only another run wrote.
    const alike = (c: CaseOutcomeCase) => maybeSameLine({ maybeSame: c.maybeSame?.map((id) => (here.has(id) ? id : `${id} (from another run)`)) }, 10);
    const cases = [...o.cases].sort(byNumber).slice(0, ROW_MAX - 2).map((c) => [c.id, c.title, word(c.type), word(c.priority), c.page, lines(c.preconditions), stepsCell(c), lines(c.expected), requirementCell(c.requirement, titles), dataCell(c), lines([...(c.flags ?? []), alike(c)])]);
    if (o.cases.length > CASE_IMPORT_MAX_ROWS) cases.push([tooManyCasesNote(o.cases.length), "", "", "", "", "", "", "", "", "", ""]);
    const pages = o.pages.map((p) => [p.path, p.url, p.purpose]);
    const pagePaths = new Set(o.pages.map((p) => p.path));
    const nodes = new Set(o.tree.map((t) => t.node));
    const tree = o.tree.map((t) => [t.node, t.parent && t.parent !== t.node && nodes.has(t.parent) ? t.parent : "", pagePaths.has(t.page) ? t.page : ""]);
    return buildXlsx(
        [
            sheet("Test cases", cases, [10, 50, 11, 10, 24, 40, 60, 50, 24, 50, 40]),
            sheet("Pages", pages, [30, 50, 60]),
            sheet("Tree", tree, [30, 30, 30]),
        ],
        { title: "Test cases" },
    );
}

/**
 * A code project's test cases as the same workbook, so the download imports into another code project.
 * Pages and Tree name each page the cases are on once, with no address, purpose or parent: a code project keeps no more than that.
 */
/** `records`: requirement record id → the record, so a case linked to one names it in the Requirement cell (FX23). */
export function manualCaseWorkbook(cases: readonly ManualCase[], records: ReadonlyMap<string, { ref: string; title: string }> = new Map()): Uint8Array {
    const pages = [...new Set(cases.map((c) => c.page).filter(Boolean))];
    return buildCaseWorkbook({
        caseAgent: false,
        runs: [],
        notOpened: 0,
        missing: [],
        pages: pages.map((path) => ({ path, url: "", title: "", purpose: "" })),
        tree: pages.map((node) => ({ node, parent: null, page: node, title: "", cases: 0 })),
        cases: cases.map((c) => ({ id: c.ref, title: c.title, type: c.automation, priority: c.priority, page: c.page, preconditions: c.preconditions, steps: c.steps, expected: c.expected.split("\n"), requirement: linkedCell(c, records), testData: c.testData })),
    });
}

function linkedCell(c: ManualCase, records: ReadonlyMap<string, { ref: string; title: string }>): string {
    const r = c.requirementId ? records.get(c.requirementId) : undefined;
    return r ? `${r.ref}: ${oneLine(r.title)}` : c.requirement;
}
