/**
 * The AI explanation of a finding, read back from its history (report-quality RQ-A, CONTRACT.md §4). Verification (verify-service.ts)
 * keeps it only as a note, "AI explanation: <explanation>[ It reads this as <class> (the rules left … open).] Next: <next>", so reports
 * can show it without a schema change. The newest such note wins; a note in another shape is not an explanation and is skipped.
 */
import type { Sql } from "../db/sql.js";

export interface StoredExplanation {
    explanation: string;
    next: string | null;
    /** When it was written (the note's time). */
    at: string;
}

const PREFIX = "AI explanation: ";
/** The class sentence verify-service.ts appends: part of the note, not of the explanation (the class is stored on the finding). */
const PICKED = /\s*It reads this as [\w ]+ \(the rules left [\w, ]+ open\)\.$/;

/** One note's explanation and next step; undefined when the note is not an AI explanation or holds none. */
export function parseExplanationNote(reason: string | null | undefined): Omit<StoredExplanation, "at"> | undefined {
    if (!reason?.startsWith(PREFIX)) return undefined;
    const body = reason.slice(PREFIX.length);
    const at = body.lastIndexOf(" Next: ");
    const head = (at < 0 ? body : body.slice(0, at)).replace(PICKED, "").trim();
    const next = at < 0 ? null : body.slice(at + " Next: ".length).trim() || null;
    return head ? { explanation: head, next } : undefined;
}

/** The newest AI explanation of a finding of this project, or undefined when it has none. */
export async function latestExplanation(sql: Sql, projectId: string, findingId: string): Promise<StoredExplanation | undefined> {
    const rows = await sql.all<{ reason: string | null; at: string }>(
        "SELECT reason, at FROM finding_events WHERE project_id = ? AND finding_id = ? AND reason LIKE 'AI explanation: %' ORDER BY seq DESC",
        projectId,
        findingId,
    );
    for (const r of rows) {
        const e = parseExplanationNote(r.reason);
        if (e) return { ...e, at: r.at };
    }
    return undefined;
}
