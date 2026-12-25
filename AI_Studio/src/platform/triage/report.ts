/**
 * The Bug Triage report of a project as an Excel workbook (the sections of Crowd4Test's triage report): intake, time to fix, bugs by
 * status, the dashboard's tiles, open bugs by priority and severity, decisions, retesting, the areas with most bugs, and Jira. Computed
 * on read from the triage tables; no names, emails or bug text, only counts, area names and Jira status names.
 */
import { buildXlsx, type XlsxCell } from "../../shared/xlsx.js";
import type { Sql } from "../db/sql.js";
import { TriageStore } from "./store.js";
import { BUG_STATUSES, DONE_STATUSES, PRIORITIES, SEVERITIES } from "./types.js";

const DAY = 86_400_000;

export function median(xs: number[]): number | null {
    if (!xs.length) return null;
    const s = [...xs].sort((a, b) => a - b);
    const m = s.length >> 1;
    return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}
const days = (xs: number[]) => {
    const m = median(xs);
    return m === null ? "No data yet" : Math.round(m * 10) / 10;
};
const percent = (n: number, d: number) => (d === 0 ? "No data yet" : `${Math.round((n / d) * 100)}%`);
/** "ai_analysed" → "AI analysed", "SEND_RETEST" → "Send retest". */
export const words = (s: string) => {
    const t = s.toLowerCase().replace(/_/g, " ");
    return t.startsWith("ai ") ? `AI ${t.slice(3)}` : t.charAt(0).toUpperCase() + t.slice(1);
};

interface Bug {
    id: string;
    status: string;
    severity: string | null;
    priority: string | null;
    area: string | null;
    source: string;
    jira_key: string | null;
    jira_status: string | null;
    jira_error: string | null;
    created_at: string;
}
interface Decision {
    bug_id: string;
    action: string;
    created_at: string;
}

/** @param duplicates the project's Duplicate detection option: off, no duplicate count is listed. */
export async function buildTriageReport(sql: Sql, projectId: string, projectName: string, windowDays: number, duplicates: boolean, now = new Date()): Promise<Uint8Array> {
    const from = new Date(now.getTime() - windowDays * DAY).toISOString();
    const to = now.toISOString();
    const at = (iso: string) => iso >= from && iso <= to;
    const bugs = await sql.all<Bug>("SELECT id, status, severity, priority, area, source, jira_key, jira_status, jira_error, created_at FROM triage_bugs WHERE project_id = ?", projectId);
    const decisions = await sql.all<Decision>(`SELECT bug_id, action, created_at FROM triage_decisions WHERE project_id = ? ORDER BY created_at, ${sql.dialect.insertionOrder()}`, projectId);
    const recs = await sql.all<{ kind: string; state: string; n: number }>(
        "SELECT kind, state, COUNT(*) AS n FROM triage_recommendations WHERE project_id = ? AND created_at >= ? AND created_at <= ? GROUP BY kind, state",
        projectId,
        from,
        to,
    );

    const inWindow = bugs.filter((b) => at(b.created_at));
    const open = bugs.filter((b) => !(DONE_STATUSES as readonly string[]).includes(b.status));
    const byBug = new Map<string, Decision[]>();
    for (const d of decisions) byBug.set(d.bug_id, [...(byBug.get(d.bug_id) ?? []), d]);
    const first = (list: Decision[], action: string, after = "") => list.find((d) => d.action === action && d.created_at >= after);
    const span = (a: string, b: string) => (Date.parse(b) - Date.parse(a)) / DAY;

    // Time to fix, over the bugs added in the window.
    const toFix: number[] = [];
    const toVerify: number[] = [];
    let reopenedAfterFix = 0;
    for (const b of inWindow) {
        const list = byBug.get(b.id) ?? [];
        const fixed = first(list, "MARK_FIXED");
        if (!fixed) continue;
        toFix.push(span(b.created_at, fixed.created_at));
        const verified = first(list, "VERIFY", fixed.created_at);
        if (verified) toVerify.push(span(fixed.created_at, verified.created_at));
        if (first(list, "REOPEN", fixed.created_at)) reopenedAfterFix += 1;
    }

    // Retest rounds sent in the window; a round ends at its bug's next VERIFY, REOPEN or SEND_RETEST.
    const rounds = decisions
        .filter((d) => d.action === "SEND_RETEST" && at(d.created_at))
        .map((d) => (byBug.get(d.bug_id) ?? []).find((n) => n.created_at > d.created_at && ["VERIFY", "REOPEN", "SEND_RETEST"].includes(n.action))?.action ?? null);

    const count = <T>(xs: T[], key: (x: T) => string | null) => {
        const m = new Map<string, number>();
        for (const x of xs) {
            const k = key(x);
            if (k) m.set(k, (m.get(k) ?? 0) + 1);
        }
        return m;
    };
    const byStatus = count(inWindow, (b) => b.status);
    const byPriority = count(open, (b) => b.priority);
    const bySeverity = count(open, (b) => b.severity);
    const byAction = count(
        decisions.filter((d) => at(d.created_at)),
        (d) => d.action,
    );
    const areas = [...count(inWindow, (b) => b.area?.trim() || null).entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 10);
    const inJira = bugs.filter((b) => b.jira_key);
    const jiraStatuses = [...count(inJira, (b) => b.jira_status).entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));

    const rows: XlsxCell[][] = [];
    const headings: number[] = [];
    const section = (title: string, lines: XlsxCell[][]) => {
        if (rows.length) rows.push([]);
        headings.push(rows.length);
        rows.push([title]);
        rows.push(...lines);
    };
    rows.push([`Bug triage report: ${projectName}`], [`Last ${windowDays} days, ${from.slice(0, 10)} to ${to.slice(0, 10)}`]);
    section("Intake", [
        ["Bugs added", inWindow.length],
        ["Imported from a file", inWindow.filter((b) => b.source === "import").length],
        ["Entered by hand", inWindow.filter((b) => b.source === "manual").length],
        ["Marked duplicate", inWindow.filter((b) => b.status === "duplicate").length],
    ]);
    section("Time to fix (bugs added in this period)", [
        ["Bugs fixed", toFix.length],
        ["Median days to fix", days(toFix)],
        ["Median days from fix to verified", days(toVerify)],
        ["Reopened after a fix", percent(reopenedAfterFix, toFix.length)],
    ]);
    section(
        "Bugs added in this period, by status",
        BUG_STATUSES.map((s) => [words(s), byStatus.get(s) ?? 0]),
    );
    // The dashboard's tiles, counted by the same code: a critical bug counts there, not under its priority.
    const tiles = (await new TriageStore(sql).summary(projectId)).tiles;
    section("Now, as on the dashboard", [
        ["Total bugs", tiles.total],
        ["Critical (fix immediately)", tiles.critical],
        ["High priority", tiles.high],
        ["Medium priority", tiles.medium],
        ["Low priority", tiles.low],
        ...(duplicates ? [["Possible duplicates", tiles.duplicates]] : []),
        ["Awaiting approval", tiles.awaitingApproval],
    ]);
    section("Open bugs by priority", [...PRIORITIES.map((p) => [p, byPriority.get(p) ?? 0]), ["Not set", open.filter((b) => !b.priority).length]]);
    section("Open bugs by severity", [...SEVERITIES.map((s) => [words(s), bySeverity.get(s) ?? 0]), ["Not set", open.filter((b) => !b.severity).length]]);
    section("Decisions made in this period", byAction.size ? [...byAction.entries()].sort((a, b) => b[1] - a[1]).map(([a, n]) => [words(a), n]) : [["None yet", 0]]);
    const recKinds = [...new Set(recs.map((r) => r.kind))].sort();
    const recCount = (kind: string, state: string) => Number(recs.find((r) => r.kind === kind && r.state === state)?.n ?? 0);
    section(
        "AI recommendations in this period",
        recKinds.length ? [["Kind", "Accepted", "Rejected", "Open"], ...recKinds.map((k) => [words(k), recCount(k, "accepted"), recCount(k, "rejected"), recCount(k, "proposed")])] : [["None yet", 0]],
    );
    section("Retesting", [
        ["Retests sent", rounds.length],
        ["Passed", rounds.filter((r) => r === "VERIFY").length],
        ["Reopened", rounds.filter((r) => r === "REOPEN").length],
        ["Waiting for a result", rounds.filter((r) => r === null).length],
        // A round ended by another send has no result of its own; listed so the four lines add up to "Retests sent".
        ["Sent again before a result", rounds.filter((r) => r === "SEND_RETEST").length],
    ]);
    section("Areas with most bugs (added in this period)", areas.length ? areas.map(([a, n]) => [a, n]) : [["No areas given", 0]]);
    section("Jira (as last checked)", [
        ["Bugs in Jira", inJira.length],
        ["Could not be checked", inJira.filter((b) => b.jira_error).length],
        ...jiraStatuses.map(([s, n]) => [`Jira status: ${s}`, n]),
    ]);
    return buildXlsx([{ name: "Bug triage report", rows, widths: [44, 14, 14, 14] }], { title: `Bug triage report: ${projectName}`, created: now, boldRows: { 0: headings }, titleRow: [0] });
}
