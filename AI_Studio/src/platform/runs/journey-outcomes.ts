/**
 * Sheet row 34.6: which of a job's planned user journeys became no test script, and why, read from the job's own events (the engine's
 * scenarios_queued, scenario_failed and scenario_skipped, the same here and on a runner). Kept in progress_json.journeys, beside what is
 * there, so the run view can name them; one journey failing never stops the others (orchestrator.ts mapLanes).
 */
import type { Repo } from "../repo.js";

export interface JourneyOutcomes {
    /** Journeys the job set out to turn into test scripts. */
    total: number;
    /** The ones that became none, each with one plain sentence saying why. */
    failed: Array<{ scenarioId: string; title: string; reason: string }>;
}

type Row = { kind: string; data_json: string | null };
const parse = (s: string | null): Record<string, unknown> => {
    try {
        return s ? (JSON.parse(s) as Record<string, unknown>) : {};
    } catch {
        return {};
    }
};
const sentence = (s: string) => {
    const line = s.split("\n")[0]!.trim();
    return line.length > 300 ? `${line.slice(0, 299)}…` : line;
};

/** Undefined when the job planned no journey to write (a check-only agent, an API-only run). `mask` hides the run's secrets. */
export function journeyOutcomes(repo: Repo, jobId: string, mask: (s: string) => string): JourneyOutcomes | undefined {
    const rows = repo.db.all<Row>("SELECT kind, data_json FROM agent_events WHERE job_id = ? AND kind IN ('scenarios_queued', 'scenario_failed', 'scenario_skipped') ORDER BY id", jobId);
    // The latest plan only: an attempt after a crash plans again, and an earlier attempt's failures say nothing about this one.
    const last = rows.map((r) => r.kind).lastIndexOf("scenarios_queued");
    if (last < 0) return undefined;
    const planned = (parse(rows[last]!.data_json).scenarios as Array<{ scenarioId: string; title: string }> | undefined) ?? [];
    const failed = new Map<string, JourneyOutcomes["failed"][number]>();
    for (const r of rows.slice(last + 1)) {
        const d = parse(r.data_json);
        const id = String(d.scenarioId ?? "");
        if (!id || failed.has(id) || !planned.some((p) => p.scenarioId === id)) continue;
        const title = String(d.title ?? planned.find((p) => p.scenarioId === id)?.title ?? id);
        failed.set(id, { scenarioId: id, title: mask(title), reason: mask(sentence(String(d.reason ?? "The test script could not be written."))) });
    }
    return { total: planned.length, failed: [...failed.values()] };
}

/** Merges `outcomes` into the job's progress_json.journeys (no migration), as preflight/service.ts keeps progress.preflight. */
export function storeJourneyOutcomes(repo: Repo, jobId: string, outcomes: JourneyOutcomes): void {
    const job = repo.getJob(jobId);
    if (!job) return;
    repo.db.run("UPDATE generation_jobs SET progress_json = ?, updated_at = ? WHERE id = ?", JSON.stringify({ ...(job.progress as object), journeys: outcomes }), new Date().toISOString(), jobId);
}

/** The job's error when no test script was made and every planned journey failed: the count and the first reason, in one sentence. */
export function allJourneysFailed(o: JourneyOutcomes | undefined): string | undefined {
    if (!o?.total || o.failed.length < o.total) return undefined;
    return `None of the ${o.total} user journeys could be turned into a test script: ${o.failed[0]!.reason.replace(/\.+$/, "")}.`;
}
