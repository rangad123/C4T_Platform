/**
 * The AI triage run of one Bug Triage project: started on request (triage/run-routes.ts) on the starting person's own key, it analyses
 * the open bugs that are new or changed since their last analysis, oldest first, CONCURRENCY at a time, and stores what analyse.ts found.
 * One run per project; a run with no progress for 10 minutes is taken over by the next, and a person may stop it (triage/run-routes.ts):
 * a bug whose analysis ends after that is not stored. One bug failing is counted and the run goes on; the key being refused stops it.
 */
import { randomUUID } from "node:crypto";
import { classifyLlmError, CLASS_RULES, type LlmErrorClass } from "../../engine/llm/errors.js";
import { JobMeter } from "../../engine/llm/metered.js";
import type { LlmClient } from "../../engine/llm/provider.js";
import type { UsageBilling } from "../../engine/llm/usage.js";
import { keyFailureWords } from "../ai/config.js";
import type { Row } from "../db/db.js";
import { HttpError } from "../http/http-error.js";
import type { Sql, SqlParam } from "../db/sql.js";
import type { UsageStore } from "../ai/usage-store.js";
import { TriageAiAnswerError } from "./ai.js";
import { analyseBug, type AnalysedMatch, type AnalyseResult, type TriageBugInput } from "./analyse.js";
import { memberHistory, reopenCount } from "./history.js";
import { liveEnd, liveStart, liveWorking, type LiveRun } from "./live.js";
import { notifyTriage, type TriageNotice } from "./notify.js";
import { bugInputOf, nowIso, OPEN_SQL, parseJson, RUN_FIELDS, runJobId, STALE_MESSAGE, STALE_MS, TriageStore, writtenByRun, type RunField } from "./store.js";
import { bugRef, isCritical, type Person, type TriageSettings } from "./types.js";

/** The most bugs one run analyses; the rest wait for the next. */
export const RUN_CAP = 200;
/** Bugs analysed at once: each takes two AI calls of a minute or more on a slow model, one after the other. */
export const CONCURRENCY = 4;
export const RUN_GOING = "A triage run is already going.";
export const LIMIT_MESSAGE = "Stopped: the AI token limit was reached. Raise the limit in Settings or wait until next month.";

const STRONG = ["exact", "likely"];

/**
 * In one transaction: refuse while a run is going, mark a stale one failed, then insert this run: `blocked` with the reason when the
 * person cannot use AI, else `running` over the open new-or-changed bugs (oldest first, at most RUN_CAP), or `done` when there are none.
 * `all` takes every open bug, the longest since its last analysis first, so starting it again carries on with the rest.
 */
export async function claimRun(sql: Sql, projectId: string, startedBy: string | null, o: { model: string; blocked?: string; all?: boolean }): Promise<{ runId: string; bugIds: string[] }> {
    return sql.tx(async (t) => {
        const now = nowIso();
        for (const r of await t.all<{ id: string; heartbeat_at: string | null; created_at: string }>("SELECT id, heartbeat_at, created_at FROM triage_runs WHERE project_id = ? AND status = 'running'", projectId)) {
            if (Date.now() - Date.parse(r.heartbeat_at ?? r.created_at) < STALE_MS) throw new HttpError(409, RUN_GOING);
            await t.run("UPDATE triage_runs SET status = 'failed', message = ?, finished_at = ? WHERE id = ?", STALE_MESSAGE, now, r.id);
        }
        const runId = randomUUID();
        const insert = (status: string, total: number, message: string | null, finishedAt: string | null) =>
            t.run(
                "INSERT INTO triage_runs (id, project_id, status, total, message, model, started_by, heartbeat_at, created_at, finished_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
                runId, projectId, status, total, message, o.model, startedBy, now, now, finishedAt,
            );
        if (o.blocked) {
            await insert("blocked", 0, o.blocked, now);
            return { runId, bugIds: [] };
        }
        // Every analysis stores the bug (updated_at), even one that keeps no suggestion, so the oldest come first.
        const ids = (
            await t.all<{ id: string }>(
                o.all
                    ? `SELECT b.id FROM triage_bugs b WHERE b.project_id = ? AND ${OPEN_SQL} ORDER BY b.updated_at, b.number`
                    : `SELECT b.id FROM triage_bugs b WHERE b.project_id = ? AND ${OPEN_SQL} AND (b.analysed_hash IS NULL OR b.analysed_hash <> b.content_hash) ORDER BY b.number`,
                projectId,
            )
        ).map((r) => r.id);
        const bugIds = ids.slice(0, RUN_CAP);
        const which = o.all ? "open bugs" : "new or changed bugs";
        if (!bugIds.length) await insert("done", 0, `No ${which} to analyse.`, now);
        else await insert("running", bugIds.length, ids.length > RUN_CAP ? `Analysing ${RUN_CAP} of ${ids.length} ${which}. ${o.all ? "Re-analyse all" : "Run"} again for the rest.` : null, null);
        return { runId, bugIds };
    });
}

export interface RunDeps {
    sql: Sql;
    usage: UsageStore;
    llm: LlmClient;
    billing: UsageBilling;
    projectId: string;
    runId: string;
    startedBy: string | null;
    bugIds: string[];
    settings: TriageSettings;
}

/** What one stored analysis changed, for the notices sent at the end. */
interface Stored {
    becameCritical: boolean;
    newDuplicates: boolean;
    toAnalysed: boolean;
}

/** What went wrong with one bug, in plain words for the run's card: never the provider's own text. */
function problemOf(e: unknown): string {
    if (e instanceof TriageAiAnswerError) return e.cutOff ? "the answer was cut off at the length limit" : "the AI's answer was not in the expected form";
    return CLASS_RULES[classifyLlmError(e).cls].sentence;
}

/** Runs in the background after the 202; never throws. */
export async function runTriage(d: RunDeps): Promise<void> {
    const { sql, projectId, runId } = d;
    const meter = new JobMeter({ backend: d.usage, jobId: runJobId(runId), projectId, billing: d.billing });
    const llm = meter.wrap(d.llm);
    const live = liveStart(runId);
    // The provider asked to slow down or failed for a moment: the client waits and asks again on its own.
    llm.setEventSink?.((e) => {
        if (e.kind === "ai_model_retry") live.problem = `${CLASS_RULES[(e.data?.cls as LlmErrorClass) ?? "unknown"]?.sentence ?? CLASS_RULES.unknown.sentence} Trying again.`;
    });
    const notices: TriageNotice[] = [];
    let anyAnalysed = false;
    let stop: string | null = null;
    try {
        const members = await new TriageStore(sql).assignees(projectId);
        const history = await memberHistory(sql, projectId);
        const acceptedCause = new Set(
            (await sql.all<{ bug_id: string }>("SELECT bug_id FROM triage_decisions WHERE project_id = ? AND action = 'ACCEPT_RECOMMENDATION' AND from_value = 'root_cause'", projectId)).map((r) => r.bug_id),
        );
        // A root cause the run wrote and no person accepted is a guess: it is not shown to the AI as an earlier bug's cause.
        const contextOf = (r: Row): TriageBugInput => {
            const b = bugInputOf(r);
            return writtenByRun(r, acceptedCause.has(b.id) ? [{ action: "ACCEPT_RECOMMENDATION", from_value: "root_cause" }] : []).rootCause ? { ...b, rootCause: null } : b;
        };
        const others = new Map((await sql.all<Row>("SELECT * FROM triage_bugs WHERE project_id = ? AND status <> 'duplicate'", projectId)).map((r) => [r.id as string, contextOf(r)]));
        const queue = [...d.bugIds];
        const worker = async () => {
            // Ends when the bugs run out, the key is refused, or the run was stopped or taken over (it is no longer running).
            for (let bugId = queue.shift(); bugId && !stop; bugId = queue.shift()) {
                if (!(await sql.get("SELECT 1 FROM triage_runs WHERE id = ? AND status = 'running'", runId))) return;
                try {
                    const s = await analyseOne(d, llm, live, bugId, others, contextOf, members, history, notices);
                    if (s?.becameCritical) notices.push({ projectId, bugId, event: "critical", actorId: null });
                    if (s?.newDuplicates) notices.push({ projectId, bugId, event: "duplicates", actorId: null });
                    anyAnalysed ||= Boolean(s?.toAnalysed);
                } catch (e) {
                    if (meter.stop) stop = LIMIT_MESSAGE;
                    else if (!(e instanceof TriageAiAnswerError)) {
                        const cls = classifyLlmError(e).cls;
                        if (cls === "auth" || cls === "credit") stop = `Stopped: ${keyFailureWords(cls)}`;
                        else console.warn("[triage] a bug could not be analysed:", cls);
                    }
                    if (!stop) await sql.run("UPDATE triage_runs SET failed = failed + 1, heartbeat_at = ? WHERE id = ? AND status = 'running'", nowIso(), runId);
                }
            }
        };
        // A worker that throws (the database) ends the run below; the others then find it no longer running.
        await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker));
    } catch (e) {
        console.warn("[triage] run failed:", e instanceof Error ? e.message : e);
        stop = "Stopped: something went wrong. Try again.";
    } finally {
        meter.finish();
        llm.setEventSink?.(undefined);
        liveEnd(runId);
    }
    const finished = await sql
        .run("UPDATE triage_runs SET status = ?, message = COALESCE(?, message), finished_at = ?, heartbeat_at = ? WHERE id = ? AND status = 'running'", stop ? "failed" : "done", stop, nowIso(), nowIso(), runId)
        .catch(() => ({ changes: 0 }));
    // A run a person stopped still tells what it found before that; one taken over tells nothing.
    if (!finished.changes && (await sql.get<{ status: string }>("SELECT status FROM triage_runs WHERE id = ?", runId).catch(() => undefined))?.status !== "stopped") return;
    if (anyAnalysed) notices.push({ projectId, event: "awaiting_review", actorId: null });
    notices.push({ projectId, runId, event: "run_finished", actorId: d.startedBy });
    for (const n of notices) await notifyTriage(sql, n);
}

async function analyseOne(
    d: RunDeps,
    llm: LlmClient,
    live: LiveRun,
    bugId: string,
    others: Map<string, TriageBugInput>,
    contextOf: (r: Row) => TriageBugInput,
    members: Person[],
    history: Awaited<ReturnType<typeof memberHistory>>,
    notices: TriageNotice[],
): Promise<Stored | null> {
    const { sql, projectId, settings } = d;
    const row = await new TriageStore(sql).bug(projectId, bugId);
    if (!row) {
        await sql.run("UPDATE triage_runs SET done = done + 1, heartbeat_at = ? WHERE id = ? AND status = 'running'", nowIso(), d.runId);
        return null;
    }
    const aiSet = parseJson<{ aiSet?: Record<string, unknown> } | null>(row.profile_json, null)?.aiSet ?? {};
    const personSet = await personSetOf(sql, row);

    const rejected = new Set(
        (await sql.all<{ other: string }>("SELECT CASE WHEN bug_id = ? THEN candidate_id ELSE bug_id END AS other FROM triage_matches WHERE (bug_id = ? OR candidate_id = ?) AND state = 'rejected'", bugId, bugId, bugId)).map((r) => r.other),
    );

    const shown = { bugId, ref: bugRef(Number(row.number)), title: String(row.title ?? "") };
    liveWorking(live, shown, "analysing");
    let matched: AnalysedMatch[] | undefined;
    try {
        const result = await analyseBug({
            // What the AI wrote last time is not what the bug was filed with.
            bug: { ...bugInputOf(row), ...(!personSet.severity && { severity: null }), ...(!personSet.priority && { priority: null }), ...(!personSet.category && { category: null }) },
            others: [...others.values()].filter((o) => o.id !== bugId),
            members,
            history,
            settings,
            llm,
            personSet,
            recurrenceCount: await reopenCount(sql, bugId),
            rejected,
            onMatches: (m) => (matched = m),
            onStep: (step) => liveWorking(live, shown, step),
            onCompareFailed: (e) => (live.problem = `${shown.ref}, duplicate check: ${problemOf(e)}; the system's matches stand.`),
        });

        const stored = await sql.tx((t) => store(t, d, row, result, aiSet));
        if (stored) others.set(bugId, contextOf(stored.row));
        return stored?.s ?? null;
    } catch (e) {
        live.problem = `${shown.ref}: ${problemOf(e)}`;
        // The duplicate check was paid for: its matches are kept though the analysis after it failed (the bug stays new or changed).
        // A new pair is told now: the next analysis finds it already proposed and would not tell it.
        if (matched)
            await sql
                .tx(async (t) => {
                    if ((await t.get("SELECT 1 FROM triage_runs WHERE id = ? AND status = 'running'", d.runId)) && (await new TriageStore(t).bug(projectId, bugId)))
                        if (await storeMatches(t, d, row, matched!)) notices.push({ projectId, bugId, event: "duplicates", actorId: null });
                })
                .catch(() => undefined);
        throw e;
    } finally {
        liveWorking(live, shown, null);
    }
}

/** Which of the bug's values are a person's: the run did not write it (entered, imported), or a person set or accepted it. */
async function personSetOf(sql: Sql, row: Row): Promise<Record<RunField, boolean>> {
    const decided = await sql.all<{ action: string; from_value: string | null }>(
        "SELECT action, from_value FROM triage_decisions WHERE bug_id = ? AND action IN ('SET_SEVERITY', 'SET_PRIORITY', 'SET_CATEGORY', 'ACCEPT_RECOMMENDATION')",
        row.id as string,
    );
    const wrote = writtenByRun(row, decided);
    return Object.fromEntries(RUN_FIELDS.map((f) => [f.key, row[f.col] != null && !wrote[f.key]])) as Record<RunField, boolean>;
}

async function store(t: Sql, d: RunDeps, analysed: Row, result: AnalyseResult, aiSet: Record<string, unknown>): Promise<{ row: Row; s: Stored } | null> {
    const bugId = analysed.id as string;
    const { projectId, runId } = d;
    const now = nowIso();
    // Counted and stored together, and only while the run goes: a run stopped meanwhile keeps the count it showed.
    if (!(await t.run("UPDATE triage_runs SET done = done + 1, heartbeat_at = ? WHERE id = ? AND status = 'running'", now, runId)).changes) return null;
    const current = await new TriageStore(t).bug(projectId, bugId);
    if (!current) return null;

    // Every kind, not only the ones this analysis gave: a value it leaves out is cleared (owner).
    await t.run("UPDATE triage_recommendations SET state = 'superseded' WHERE bug_id = ? AND state = 'proposed'", bugId);
    for (const r of result.recommendations) {
        await t.run(
            "INSERT INTO triage_recommendations (id, project_id, bug_id, run_id, kind, value_json, rationale, evidence_json, confidence, state, model, prompt_version, created_at) VALUES (?,?,?,?,?,?,?,?,?,'proposed',?,?,?)",
            randomUUID(), projectId, bugId, runId, r.kind, JSON.stringify(r.value), r.rationale, JSON.stringify(r.evidence), r.confidence, r.model, r.promptVersion, now,
        );
    }

    const newDuplicates = d.settings.options.duplicates && (await storeMatches(t, d, analysed, result.matches, result.differentDefects));

    // Read again here: a person may have set or accepted a value (even the same one) while the AI was working.
    const personSet = await personSetOf(t, current);
    const set: Record<string, SqlParam> = { profile_json: "", analysed_hash: analysed.content_hash as string, updated_at: now };
    const nextAiSet = { ...aiSet };
    for (const f of RUN_FIELDS) {
        const value = result[f.key];
        // A person's value wins; so does one a person changed while the AI was working.
        if (personSet[f.key] || current[f.col] !== analysed[f.col]) continue;
        if (value == null) {
            // An option switched off was not asked for: what the AI gave before stays (follow-up B is about a value the AI left out).
            if (!d.settings.options[f.key]) continue;
            // Left out this time: the value an earlier run wrote is cleared (owner), back to the value as filed, as a rejected one is (routes.ts).
            if (current[f.col] == null) continue;
            set[f.col] = f.col === "root_cause" ? null : ((current[`filed_${f.col}`] as string | null) ?? null);
            delete nextAiSet[f.key];
            continue;
        }
        set[f.col] = value;
        nextAiSet[f.key] = value;
    }
    set.profile_json = JSON.stringify({ ...result.profile, aiSet: nextAiSet });
    if (result.aiConfidence != null) set.ai_confidence = result.aiConfidence;
    const toAnalysed = current.status === "new";
    if (toAnalysed) set.status = "ai_analysed";
    const cols = Object.keys(set);
    await t.run(`UPDATE triage_bugs SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`, ...cols.map((c) => set[c]!), bugId);
    const row = { ...current, ...set };
    return { row, s: { becameCritical: !isCritical(current) && isCritical(row), newDuplicates, toAnalysed } };
}

/**
 * The pairs this analysis found, stored; a pair a person decided stays as decided. True when a new exact or likely pair was raised.
 * `different`: bugs the AI called a different defect: their proposed related pair goes, whichever bug proposed it.
 */
async function storeMatches(t: Sql, d: RunDeps, analysed: Row, matches: AnalysedMatch[], different: string[] = []): Promise<boolean> {
    const bugId = analysed.id as string;
    let newDuplicates = false;
    const kept: string[] = [];
    for (const m of matches) {
        const was = await t.get<{ id: string; state: string; kind: string }>(
            "SELECT id, state, kind FROM triage_matches WHERE (bug_id = ? AND candidate_id = ?) OR (bug_id = ? AND candidate_id = ?)",
            bugId, m.candidateId, m.candidateId, bugId,
        );
        const strong = STRONG.includes(m.kind);
        if (was && (was.state === "accepted" || was.state === "rejected")) {
            kept.push(was.id); // a person decided this pair
            continue;
        }
        if (was) {
            await t.run("UPDATE triage_matches SET kind = ?, method = ?, confidence = ?, signals_json = ?, explanation = ?, state = 'proposed' WHERE id = ?", m.kind, m.method, m.confidence, JSON.stringify(m.signals), m.explanation, was.id);
            kept.push(was.id);
            if (strong && (was.state !== "proposed" || !STRONG.includes(was.kind))) newDuplicates = true;
        } else {
            const id = randomUUID();
            await t.run(
                "INSERT INTO triage_matches (id, project_id, bug_id, candidate_id, kind, method, confidence, signals_json, explanation, state, created_at) VALUES (?,?,?,?,?,?,?,?,?,'proposed',?)",
                id, d.projectId, bugId, m.candidateId, m.kind, m.method, m.confidence, JSON.stringify(m.signals), m.explanation, nowIso(),
            );
            kept.push(id);
            if (strong) newDuplicates = true;
        }
    }
    // This bug's earlier proposals that the new analysis no longer makes. Pairs another bug proposed are dropped only when this bug changed
    // since its last analysis: on a first analysis it may simply not have compared with that bug (pool and match limits).
    // Re-analyse all also takes bugs whose text is as last analysed: those are not changed.
    const changed = analysed.analysed_hash != null && analysed.analysed_hash !== analysed.content_hash;
    await t.run(
        `UPDATE triage_matches SET state = 'superseded' WHERE (bug_id = ?${changed ? " OR candidate_id = ?" : ""}) AND state = 'proposed'${kept.length ? ` AND id NOT IN (${kept.map(() => "?").join(",")})` : ""}`,
        ...(changed ? [bugId, bugId] : [bugId]), ...kept,
    );
    if (different.length)
        await t.run(`UPDATE triage_matches SET state = 'superseded' WHERE candidate_id = ? AND state = 'proposed' AND kind = 'related' AND bug_id IN (${different.map(() => "?").join(",")})`, bugId, ...different);
    return newDuplicates;
}
