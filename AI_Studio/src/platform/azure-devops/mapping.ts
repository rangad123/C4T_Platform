/**
 * An Azure DevOps Bug as the triage engine reads it (TriageBugInput). The HTML fields become plain text (line breaks and list items kept),
 * the repro steps give the steps and, when they have "Expected"/"Actual" sections, the expected and actual results. Every text goes
 * through the shared redaction before it can reach a model.
 *
 * Severity "1 - Critical" .. "4 - Low" → critical .. low. Priority 1 .. 4 → P0 .. P3 (Azure DevOps 1 is the most urgent, like P0); ADO_SEVERITY
 * and ADO_PRIORITY map back.
 * State: New/Active and the other open states → new, Resolved/Done → fixed, Closed → closed, Removed → not_a_bug.
 */
import { redactText } from "../../shared/redact-text.js";
import type { TriageBugInput } from "../triage/analyse.js";
import type { BugStatus, Priority, Severity } from "../triage/types.js";
import type { AdoWorkItem } from "./types.js";

/** The fields toBugInput reads: what getWorkItems asks for. */
export const BUG_FIELDS = [
    "System.Id",
    "System.Title",
    "System.Description",
    "System.State",
    "System.AreaPath",
    "System.CreatedDate",
    "System.Tags",
    "Microsoft.VSTS.TCM.ReproSteps",
    "Microsoft.VSTS.TCM.SystemInfo",
    "Microsoft.VSTS.Common.Severity",
    "Microsoft.VSTS.Common.Priority",
] as const;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", hellip: "…", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“" };

function decodeEntities(s: string): string {
    return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
        if (e[0] === "#") {
            const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
            return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
        }
        return ENTITIES[e.toLowerCase()] ?? m;
    });
}

/** A block edge starts a new line, but next blocks (</div><div>) do not make an empty one; only <br> does. */
const block = (out: string) => (/\n[ \t]*$/.test(out) || !out.trim() ? out : `${out}\n`);
const BLOCK = new Set(["p", "div", "h1", "h2", "h3", "h4", "h5", "h6", "tr", "table", "blockquote", "pre", "ul", "ol"]);

/** Azure DevOps rich text → plain text: blocks and <br> are line breaks, list items "- " or "1. ", entities decoded. */
export function htmlToText(html: string): string {
    const lists: Array<{ ordered: boolean; n: number }> = [];
    let out = "";
    const src = html.replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, "").replace(/<!--[\s\S]*?-->/g, "");
    for (const m of src.matchAll(/<(\/?)([a-z][a-z0-9]*)\b[^>]*>|([^<]+)|</gi)) {
        if (m[3] !== undefined || m[2] === undefined) {
            out += decodeEntities(m[3] ?? "<").replace(/[ \t\r\n ]+/g, " ");
            continue;
        }
        const closing = m[1] === "/";
        const tag = m[2].toLowerCase();
        if (tag === "br") out += "\n";
        else if (tag === "ul" || tag === "ol") {
            out = block(out);
            if (closing) lists.pop();
            else lists.push({ ordered: tag === "ol", n: 0 });
        } else if (tag === "li") {
            out = block(out);
            if (!closing) {
                const list = lists.at(-1);
                const indent = "  ".repeat(Math.max(0, lists.length - 1));
                out += `${indent}${list?.ordered ? `${++list.n}.` : "-"} `;
            }
        } else if (tag === "td" || tag === "th") {
            if (closing) out += " | ";
        } else if (BLOCK.has(tag)) out = block(out);
    }
    return out
        .split("\n")
        .map((l) => l.replace(/(?:\s*\|)+\s*$/, "").trimEnd())
        // Only a list item keeps its indent (nesting); a marker is followed by one space.
        .map((l) => (/^\s*(?:-|\d+\.) /.test(l) ? l.replace(/^(\s*(?:-|\d+\.)) +/, "$1 ") : l.trimStart()))
        .join("\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

const HEADING = /^(?:\*\*)?(expected|actual)(?:\s+(?:results?|behaviou?r|outcome))?(?:\*\*)?\s*(?::\s*(?:\*\*)?\s*(.*)|$)/i;

/** Repro steps split at "Expected …:" and "Actual …:" lines (a heading line alone or with its text after the colon). */
export function splitSections(text: string): { steps: string | null; expected: string | null; actual: string | null } {
    const parts: Record<"steps" | "expected" | "actual", string[]> = { steps: [], expected: [], actual: [] };
    let at: keyof typeof parts = "steps";
    for (const line of text.split("\n")) {
        // The Bug form's editor numbers the lines of a list: "3. Expected: ..." is a heading too.
        const h = HEADING.exec(line.trim().replace(/^(?:[-*]|\d+[.)])\s+/, ""));
        if (h) {
            at = h[1]!.toLowerCase() as "expected" | "actual";
            if (h[2]?.trim()) parts[at].push(h[2].trim());
            continue;
        }
        parts[at].push(line);
    }
    const join = (l: string[]) => l.join("\n").trim() || null;
    return { steps: join(parts.steps), expected: join(parts.expected), actual: join(parts.actual) };
}

const str = (v: unknown): string => (typeof v === "string" ? v : v == null ? "" : String(v));
/** Plain, redacted text of an HTML field; null when it is empty. */
const plain = (v: unknown): string | null => {
    const t = htmlToText(str(v));
    return t ? redactText(t) : null;
};

const SEVERITY: Record<string, Severity> = { "1": "critical", "2": "high", "3": "medium", "4": "low" };
const PRIORITY: Record<string, Priority> = { "1": "P0", "2": "P1", "3": "P2", "4": "P3" };
/** The other way, for writing a value the AI set (writeback.ts): Azure DevOps' exact Severity strings and Priority numbers. */
export const ADO_SEVERITY: Record<Severity, string> = { critical: "1 - Critical", high: "2 - High", medium: "3 - Medium", low: "4 - Low" };
export const ADO_PRIORITY: Record<Priority, number> = { P0: 1, P1: 2, P2: 3, P3: 4 };
const STATUS: Record<string, BugStatus> = {
    new: "new",
    proposed: "new",
    "to do": "new",
    active: "new",
    committed: "new",
    approved: "new",
    "in progress": "new",
    doing: "new",
    resolved: "fixed",
    done: "fixed",
    closed: "closed",
    removed: "not_a_bug",
};

/** The headings writeback.ts puts above the report as submitted; what follows one is the original, what is above it is ours. */
export const ORIGINAL_REPORT = "Original report (as submitted)";
export const ORIGINAL_STEPS = "Original steps (as submitted)";
/** Just above ORIGINAL_STEPS (or ORIGINAL_REPORT): the reporter's title, kept there when the triage gave the work item a clearer one. */
export const ORIGINAL_TITLE = "Original title (as submitted)";

/** Where our heading is in a field: its start and the end of its markup, or null. */
function headingAt(html: string, heading: string): { start: number; end: number } | null {
    const esc = heading.replace(/[()]/g, "\\$&");
    // Our "<hr><p><strong>heading</strong></p>", allowing for what Azure DevOps' editor may change about it (<hr/>, <b>, <div>, spaces).
    const m = new RegExp(`(?:<hr\\b[^>]*>\\s*)?(?:<(?:p|div)\\b[^>]*>\\s*)?(?:<(?:strong|b)\\b[^>]*>\\s*)?${esc}\\s*(?:</(?:strong|b)>\\s*)?(?:</(?:p|div)>)?`, "i").exec(html);
    return m ? { start: m.index, end: m.index + m[0].length } : null;
}

/**
 * The part of a field the reporter wrote: everything after our heading when an earlier triage wrote one, else the whole field. So a
 * second triage of the same Bug reads (and keeps) only the original, never our own wording.
 */
export function originalPart(html: string, heading: string): string {
    const at = headingAt(html, heading);
    return at ? html.slice(at.end) : html;
}

/**
 * The reporter's title an earlier triage kept in a field (between ORIGINAL_TITLE and that field's `heading`), as plain text; null when
 * there is none. It lives on the work item, so it outlasts AI Studio's own database and a person's later edits of the title.
 */
export function originalTitle(html: string, heading: string): string | null {
    const title = headingAt(html, ORIGINAL_TITLE);
    const original = headingAt(html, heading);
    if (!title || !original || original.start < title.end) return null;
    return htmlToText(html.slice(title.end, original.start)).replace(/\s+/g, " ").trim() || null;
}

/** The work item id a relation points at (…/workItems/<id>). */
export const linkedId = (url: string): number | null => {
    const m = /\/workItems\/(\d+)\b/i.exec(url);
    return m ? Number(m[1]) : null;
};

export function toBugInput(item: AdoWorkItem): TriageBugInput {
    const f = item.fields;
    // The reporter's title when a triage replaced it (writeback.ts keeps it in the repro steps or the description), so the AI never reads
    // our own wording as the report.
    const keptTitle = originalTitle(str(f["Microsoft.VSTS.TCM.ReproSteps"]), ORIGINAL_STEPS) ?? originalTitle(str(f["System.Description"]), ORIGINAL_REPORT);
    const repro = plain(originalPart(str(f["Microsoft.VSTS.TCM.ReproSteps"]), ORIGINAL_STEPS));
    const sections = repro ? splitSections(repro) : { steps: null, expected: null, actual: null };
    const area = str(f["System.AreaPath"]).split("\\").pop()?.trim();
    // "Duplicate Of" is Duplicate-Reverse: this item duplicates the linked one.
    const dup = item.relations?.find((r) => r.rel === "System.LinkTypes.Duplicate-Reverse");
    const dupId = dup ? linkedId(dup.url) : null;
    return {
        id: String(item.id),
        number: item.id,
        title: redactText(keptTitle ?? htmlToText(str(f["System.Title"]))) || `Work item ${item.id}`,
        description: plain(originalPart(str(f["System.Description"]), ORIGINAL_REPORT)),
        steps: sections.steps,
        expected: sections.expected,
        actual: sections.actual,
        environment: plain(f["Microsoft.VSTS.TCM.SystemInfo"]),
        area: area ? redactText(area, 200) : null,
        category: null,
        severity: SEVERITY[str(f["Microsoft.VSTS.Common.Severity"]).trim().charAt(0)] ?? null,
        priority: PRIORITY[str(f["Microsoft.VSTS.Common.Priority"]).trim()] ?? null,
        status: STATUS[str(f["System.State"]).trim().toLowerCase()] ?? "new",
        rootCause: null,
        duplicateOf: dupId === null ? null : String(dupId),
        createdAt: str(f["System.CreatedDate"]) || new Date(0).toISOString(),
    };
}
