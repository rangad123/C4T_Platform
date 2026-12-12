/**
 * Seen elsewhere: the same defect reported in another Bug Triage project of the same organisation that the person can see. Facts only
 * (the same error, or an exact or likely score from score.ts); a project without an organisation is never compared.
 */
import type { Row } from "../db/db.js";
import type { Sql } from "../db/sql.js";
import { matchFactsOf } from "./analyse.js";
import { NORMALISER_VERSION, type ReportFacts } from "./extract.js";
import { BARE_STATUS, compareVerdicts, scoreDeterministic, type MatchFacts, type Verdict } from "./score.js";
import { bugInputOf, parseJson, type BugDetail } from "./store.js";
import { bugRef, type BugStatus } from "./types.js";

export const SEEN_ELSEWHERE_MAX = 10;
/** The newest bugs of the other projects that are compared; a page view stays quick in a large organisation. */
const CANDIDATES_MAX = 5000;

/** The facts the last analysis stored (profile_json) while the text is unchanged since; read from the text only for a bug not analysed as it is. */
function factsOf(r: Row): MatchFacts {
    const stored = r.analysed_hash != null && r.analysed_hash === r.content_hash ? parseJson<ReportFacts | null>(r.profile_json, null) : null;
    return matchFactsOf(bugInputOf(r), stored?.version === NORMALISER_VERSION ? stored : undefined);
}

/** `visible`: the projects the person may see (null: all of them, as the project list reads it). */
export async function seenElsewhere(sql: Sql, projectId: string, bug: Row, visible: { has(id: string): boolean } | null): Promise<BugDetail["seenElsewhere"]> {
    const org = (await sql.get<{ o: string | null }>("SELECT organization_id AS o FROM projects WHERE id = ?", projectId))?.o;
    if (!org) return [];
    const projects = (await sql.all<{ id: string; name: string }>("SELECT id, name FROM projects WHERE organization_id = ? AND id <> ? AND project_type = 'triage'", org, projectId)).filter(
        (p) => !visible || visible.has(p.id),
    );
    if (!projects.length) return [];
    const names = new Map(projects.map((p) => [p.id, p.name]));
    const rows = await sql.all<Row>(
        `SELECT * FROM triage_bugs WHERE project_id IN (${projects.map(() => "?").join(",")}) AND status <> 'duplicate' ORDER BY created_at DESC LIMIT ?`,
        ...projects.map((p) => p.id),
        CANDIDATES_MAX,
    );
    const mine = matchFactsOf(bugInputOf(bug));
    const byId = new Map(rows.map((r) => [r.id as string, r]));
    const hits: Verdict[] = [];
    for (const r of rows) {
        // A duplicate link never crosses projects; only the technical facts count here.
        const v = scoreDeterministic({ ...mine, duplicateOfId: null }, { ...factsOf(r), duplicateOfId: null });
        // A bare HTTP status ("http 500") alone is shared by unrelated bugs, so it does not count.
        if (v && (v.kind === "exact" || v.kind === "likely" || v.signals.some((s) => s.signal === "errorSignature" && !BARE_STATUS.test(s.detail)))) hits.push(v);
    }
    return hits
        .sort(compareVerdicts)
        .slice(0, SEEN_ELSEWHERE_MAX)
        .map((v) => {
            const r = byId.get(v.candidateBugId)!;
            return { projectId: r.project_id as string, projectName: names.get(r.project_id as string) ?? "", bugId: r.id as string, ref: bugRef(Number(r.number)), title: r.title as string, status: r.status as BugStatus };
        });
}
