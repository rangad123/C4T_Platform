/**
 * What a project's own past says about one bug (port of Crowd4Test's triage history/history.service.ts, within one project): how often
 * it was reopened, whether it is a fixed bug come back, a frequently affected area, an environment that keeps failing, earlier bugs
 * with a similar root cause. Plus who fixed which kind of bug, for the assignee suggestion (analyse.ts).
 */
import type { Row } from "../db/db.js";
import type { Sql } from "../db/sql.js";
import type { MemberHistory } from "./analyse.js";
import { extractErrorSignature, parseEnvironment } from "./extract.js";
import { CONTEXT_MAX, HOT_AREA_MIN, REPEAT_ENV_MIN, SAME_EVENT_MS, SIMILAR_MAX, WINDOW_DAYS } from "./history-constants.js";
import { BARE_STATUS } from "./score.js";
import { norm, writtenByRun, type HistorySignal } from "./store.js";
import { bugRef, type BugStatus, type Category } from "./types.js";

const SETTLED: readonly BugStatus[] = ["verified", "closed"];
const DAY_MS = 86_400_000;
const short = (s: string, n = 200) => (s.length > n ? `${s.slice(0, n - 3)}...` : s);
const times = (n: number) => (n === 1 ? "once" : `${n} times`);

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

type Other = { id: string; number: number; area: string | null; environment: string | null; created_at: string; status: BugStatus; root_cause: string | null; profile_json: string | null; title: string; description: string | null; steps: string | null; actual: string | null };
const refsOf = (bugs: Other[]) => bugs.slice(0, CONTEXT_MAX).map((b) => ({ id: b.id, ref: bugRef(b.number) }));

/** The history signals of one bug, all within its project. */
export async function historySignals(sql: Sql, projectId: string, bug: Row, now = new Date()): Promise<HistorySignal[]> {
    const bugId = bug.id as string;
    const signals: HistorySignal[] = [];

    const reopened = await reopenCount(sql, bugId);
    if (reopened) signals.push({ kind: "reopened", text: `Reopened ${times(reopened)} after it was thought fixed.`, refs: [] });

    const all = await sql.all<Other>(
        "SELECT id, number, area, environment, created_at, status, root_cause, profile_json, title, description, steps, actual FROM triage_bugs WHERE project_id = ? AND id <> ? AND status <> 'duplicate' ORDER BY number DESC",
        projectId,
        bugId,
    );
    const byId = new Map(all.map((b) => [b.id, b]));

    // Recurred: the same defect as a bug that was already verified or closed (a proposed or accepted match, or marked its duplicate).
    const matched = await sql.all<{ other: string }>(
        "SELECT CASE WHEN bug_id = ? THEN candidate_id ELSE bug_id END AS other FROM triage_matches WHERE (bug_id = ? OR candidate_id = ?) AND kind IN ('exact', 'likely') AND state IN ('proposed', 'accepted')",
        bugId,
        bugId,
        bugId,
    );
    const settled = [...new Set([...matched.map((m) => m.other), ...(bug.duplicate_of ? [bug.duplicate_of as string] : [])])]
        .map((id) => byId.get(id))
        .filter((b): b is Other => !!b && SETTLED.includes(b.status));
    if (settled.length) {
        const refs = refsOf(settled);
        signals.push({ kind: "recurred", text: `Looks like ${refs.map((r) => r.ref).join(", ")}, which ${settled.length === 1 ? "was" : "were"} already fixed and verified.`, refs });
    }

    const since = now.getTime() - WINDOW_DAYS * DAY_MS;
    const recent = all.filter((b) => Date.parse(b.created_at) >= since);

    const area = norm(bug.area as string | null);
    if (area) {
        const same = recent.filter((b) => norm(b.area) === area);
        if (same.length + 1 >= HOT_AREA_MIN) {
            signals.push({ kind: "hot_area", text: `The ${short(String(bug.area).trim(), 80)} area had ${same.length + 1} bugs in the last ${WINDOW_DAYS} days.`, refs: refsOf(same) });
        }
    }

    const env = parseEnvironment(bug.environment as string | null);
    for (const dimension of ["browser", "os", "device"] as const) {
        const value = env[dimension];
        if (!value) continue;
        const same = recent.filter((b) => norm(parseEnvironment(b.environment)[dimension]) === norm(value));
        if (same.length + 1 >= REPEAT_ENV_MIN) {
            signals.push({ kind: "repeated_environment", text: `${value} appears in ${same.length + 1} bugs in the last ${WINDOW_DAYS} days.`, refs: refsOf(same) });
        }
    }

    // Similar root causes: an earlier bug with a root cause that shows the same error, or is in the same area.
    const found = extractErrorSignature(bug.actual as string | null, bug.description as string | null, bug.steps as string | null, bug.title as string);
    // A bare HTTP status ("http 500") is shared by unrelated causes, so it is not the same error.
    const signature = found && !BARE_STATUS.test(found) ? found : null;
    // A root cause the run wrote and no person accepted is the AI's guess, not that bug's cause (as run.ts keeps it from the AI's context).
    const accepted = new Set(
        (await sql.all<{ bug_id: string }>("SELECT bug_id FROM triage_decisions WHERE project_id = ? AND action = 'ACCEPT_RECOMMENDATION' AND from_value = 'root_cause'", projectId)).map((r) => r.bug_id),
    );
    const guessed = (b: Other) => writtenByRun(b, accepted.has(b.id) ? [{ action: "ACCEPT_RECOMMENDATION", from_value: "root_cause" }] : []).rootCause;
    let similar = 0;
    for (const b of all) {
        if (similar >= SIMILAR_MAX) break;
        if (!b.root_cause?.trim() || guessed(b)) continue;
        const sameError = signature !== null && norm(extractErrorSignature(b.actual, b.description, b.steps, b.title)) === norm(signature);
        if (!sameError && !(area && norm(b.area) === area)) continue;
        similar++;
        signals.push({ kind: "similar_root_cause", text: `${bugRef(b.number)} had a similar cause: ${short(b.root_cause.trim())}`, refs: [{ id: b.id, ref: bugRef(b.number) }] });
    }
    return signals;
}
