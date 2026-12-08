/**
 * What a project's own past says to a triage run (analyse.ts): how often a bug was reopened (the priority model), and who fixed which
 * kind of bug (the assignee suggestion).
 */
import type { Sql } from "../sql.js";
import type { MemberHistory } from "./analyse.js";
import { SAME_EVENT_MS } from "./history-constants.js";
import type { BugStatus, Category } from "./types.js";

/** Reopen decisions of one bug, with rows written seconds apart by one action counted once. */
export function reopenEvents(at: string[]): number {
    let n = 0;
    let last = -Infinity;
    for (const t of [...at].map((x) => Date.parse(x)).sort((a, b) => a - b)) {
        if (t - last > SAME_EVENT_MS) n++;
        last = t;
    }
    return n;
}

export async function reopenCount(sql: Sql, bugId: string): Promise<number> {
    const rows = await sql.all<{ created_at: string }>("SELECT created_at FROM triage_decisions WHERE bug_id = ? AND action = 'REOPEN'", bugId);
    return reopenEvents(rows.map((r) => r.created_at));
}

/** Who each assigned bug of the project went to, with its category and status: the assignee suggestion counts the fixed ones. */
export async function memberHistory(sql: Sql, projectId: string): Promise<MemberHistory[]> {
    const rows = await sql.all<{ assignee_id: string; category: Category | null; status: BugStatus }>(
        "SELECT assignee_id, category, status FROM triage_bugs WHERE project_id = ? AND assignee_id IS NOT NULL",
        projectId,
    );
    return rows.map((r) => ({ assigneeId: r.assignee_id, category: r.category, status: r.status }));
}
