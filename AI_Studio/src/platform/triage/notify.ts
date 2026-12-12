/**
 * In-app notifications for Bug Triage events: who is told follows notify-rules.ts (ported from Crowd4Test), the rows go to the
 * notifications table (notification-store.ts). Callers (decisions, the AI run) call it after their write commits; it never throws, so
 * a notice that cannot be written never undoes or fails the work that caused it.
 */
import { NotificationStore } from "../alerts/notification-store.js";
import type { Sql } from "../db/sql.js";
import { applyRules, copyOf, recipientsOf, type TriageEvent } from "./notify-rules.js";
import { WARNED_PAIR_SQL } from "./store.js";
import { bugRef, isCritical } from "./types.js";

export interface TriageNotice {
    projectId: string;
    bugId?: string;
    runId?: string;
    event: TriageEvent;
    /** The person who acted; never notified about their own action. */
    actorId: string | null;
    /** For assigned / retest: the person asked. */
    targetUserId?: string | null;
}

interface BugFacts {
    number: number;
    title: string;
    severity: string | null;
    priority: string | null;
    assignee_id: string | null;
    retester_id: string | null;
}

const inList = (ids: string[]) => ids.map(() => "?").join(",");

/**
 * The project's members who approve there: Project Admins, and local owners whose role in the project is owner. Crowd4Test grants
 * are not stored here, and approving needs Project Admin anyway (canApprove in auth/project-scope.ts).
 */
async function approversOf(sql: Sql, projectId: string): Promise<string[]> {
    const rows = await sql.all<{ user_id: string }>(
        "SELECT up.user_id FROM user_projects up JOIN users u ON u.id = up.user_id WHERE up.project_id = ? AND (up.project_admin = 1 OR (u.c4t_role IS NULL AND u.role = 'owner' AND up.role = 'owner'))",
        projectId,
    );
    return rows.map((r) => r.user_id);
}

/** Critical by the person's value, else the newest AI value still standing. */
async function criticalNow(sql: Sql, bugId: string, bug: BugFacts): Promise<boolean> {
    let { severity, priority } = bug;
    if (!severity || !priority) {
        const recs = await sql.all<{ kind: string; value_json: string }>(
            "SELECT kind, value_json FROM triage_recommendations WHERE bug_id = ? AND kind IN ('severity', 'priority') AND state IN ('proposed', 'accepted') ORDER BY created_at DESC",
            bugId,
        );
        const ai = (kind: string): string | null => {
            const r = recs.find((x) => x.kind === kind);
            const v = r ? (JSON.parse(r.value_json) as Record<string, unknown>)[kind] : undefined;
            return typeof v === "string" ? v : null;
        };
        severity ??= ai("severity");
        priority ??= ai("priority");
    }
    return isCritical({ severity, priority });
}

async function deliver(sql: Sql, n: TriageNotice): Promise<void> {
    const project = await sql.get<{ name: string }>("SELECT name FROM projects WHERE id = ?", n.projectId);
    if (!project) return;
    const bug = n.bugId
        ? await sql.get<BugFacts>("SELECT number, title, severity, priority, assignee_id, retester_id FROM triage_bugs WHERE id = ? AND project_id = ?", n.bugId, n.projectId)
        : undefined;
    const run = n.runId
        ? await sql.get<{ status: string; done: number; failed: number; message: string | null; started_by: string | null }>(
              "SELECT status, done, failed, message, started_by FROM triage_runs WHERE id = ? AND project_id = ?",
              n.runId,
              n.projectId,
          )
        : undefined;
    if (n.event === "run_finished" ? !run : !bug && n.event !== "awaiting_review") return;
    if (n.event === "critical" && !(await criticalNow(sql, n.bugId!, bug!))) return;
    const duplicates =
        n.event === "duplicates"
            ? Number((await sql.get<{ c: number }>(`SELECT COUNT(*) AS c FROM triage_matches WHERE (bug_id = ? OR candidate_id = ?) AND ${WARNED_PAIR_SQL}`, n.bugId!, n.bugId!))?.c ?? 0)
            : 0;
    if (n.event === "duplicates" && duplicates === 0) return;

    const named = recipientsOf(n.event, {
        targetUserId: n.targetUserId ?? null,
        assigneeId: bug?.assignee_id ?? null,
        retesterId: bug?.retester_id ?? null,
        approvers: n.event === "critical" || n.event === "duplicates" || n.event === "awaiting_review" ? await approversOf(sql, n.projectId) : [],
        runStarter: run?.started_by ?? null,
    });
    if (!named.length) return;
    // Only active people who still reach the project, as ProjectScope.allowed reads it: all projects, or a membership (for a customer,
    // in their own organisation's project). Someone removed from it gets nothing.
    const people = (
        await sql.all<{ id: string }>(
            `SELECT u.id FROM users u WHERE u.id IN (${inList(named)}) AND u.role IS NOT NULL AND u.status = 'active'
               AND (COALESCE(u.project_access, 'all') <> 'only' OR EXISTS (
                   SELECT 1 FROM user_projects up JOIN projects p ON p.id = up.project_id WHERE up.user_id = u.id AND up.project_id = ?
                     AND (COALESCE(u.c4t_role, '') <> 'CUSTOMER' OR p.organization_id = u.organization_id)))`,
            ...named,
            n.projectId,
        )
    ).map((r) => r.id);
    if (!people.length) return;

    // Awaiting review is one notice per project (a run can leave many bugs to decide), like the run's own notice.
    const projectWide = n.event === "awaiting_review" || n.event === "run_finished" || !bug;
    const href = projectWide ? `#/projects/${n.projectId}` : `#/projects/${n.projectId}/triage/${n.bugId}`;
    const copy = copyOf(n.event, { ref: bug ? bugRef(bug.number) : "", bugTitle: bug?.title ?? "", projectName: project.name, duplicates, run: run ?? null });
    const ids = inList(people);
    const unreadSame = await sql.all<{ user_id: string }>(`SELECT user_id FROM notifications WHERE user_id IN (${ids}) AND kind = ? AND href = ? AND title = ? AND read_at IS NULL`, ...people, n.event, href, copy.title);
    const criticalBefore = n.event === "critical" ? await sql.all<{ user_id: string }>(`SELECT user_id FROM notifications WHERE user_id IN (${ids}) AND kind = 'critical' AND href = ?`, ...people, href) : [];
    const unread = await sql.all<{ user_id: string; c: number }>(`SELECT user_id, COUNT(*) AS c FROM notifications WHERE user_id IN (${ids}) AND project_id = ? AND read_at IS NULL GROUP BY user_id`, ...people, n.projectId);

    const { sent } = applyRules({
        event: n.event,
        // The run's finish is the AI's doing, not its starter's: the starter is told even when the caller names them.
        actorId: n.event === "run_finished" ? null : n.actorId,
        candidates: people,
        unreadSame: new Set(unreadSame.map((r) => r.user_id)),
        criticalBefore: new Set(criticalBefore.map((r) => r.user_id)),
        unreadInProject: new Map(unread.map((r) => [r.user_id, Number(r.c)])),
    });
    const store = new NotificationStore(sql);
    for (const userId of sent) await store.add({ userId, projectId: n.projectId, kind: n.event, title: copy.title, body: copy.body, href });
}

export async function notifyTriage(sql: Sql, notice: TriageNotice): Promise<void> {
    try {
        await deliver(sql, notice);
    } catch (e) {
        console.warn("[triage] notification failed:", e instanceof Error ? e.message : e);
    }
}
