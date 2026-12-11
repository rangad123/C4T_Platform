/**
 * Continuing a stopped exploration (POST /api/projects/:id/explorations/:jobId/continue, explore/plans-routes.ts), or retrying a failed agent run
 * (POST …/workspace/:agentId/runs/:jobId/retry, testing-agents/workspace-routes.ts), instead of starting it again.
 *
 * - Every web exploration keeps a checkpoint as it goes (engine/orchestrator.ts saveCheckpoint): after the crawl, and
 *   after the AI's reading of the application. Continuing starts from the newest one, so pages already crawled are not crawled again and a
 *   finished reading is not asked for again. A stop during the crawl, or during planning, starts that stage again from its beginning: a
 *   crawl's half-built page list and navigation, and a planning call's unfinished answer, are not kept.
 * - A stopped creation (tests being made from a plan) keeps every test it made. Continuing makes only the plan's ideas that have no test
 *   yet, runs the kept tests that have no result yet, and makes no check a second time (engine GenerationRequest.carry).
 */
import { CHECKPOINT_ARTIFACT, type CarriedTest, type ExploreCheckpoint } from "../../engine/orchestrator.js";
import type { Scenario } from "../../engine/spec/schema.js";
import type { JobRow, Repo } from "../repo.js";
import type { ArtifactStore } from "../storage/storage.js";

const isCheckpoint = (v: unknown): v is ExploreCheckpoint => {
    const c = v as ExploreCheckpoint | null;
    return !!c && c.version === 1 && (c.stage === "discovered" || c.stage === "understood") && !!c.model && Array.isArray(c.model.pages) && Array.isArray(c.model.apis) && Array.isArray(c.accessReach) && Array.isArray(c.apiAccess);
};

export type ResumeFrom = "pages" | "reading" | "start";

/**
 * Where a new run of `jobId` would carry on, from the checkpoint stored now: "pages" (the crawl is kept), "reading" (the AI's reading too)
 * or "start" (none is kept: the run kept nothing yet, or a newer run of its agent replaced it, dropOlderCheckpoints).
 */
export async function resumeFrom(repo: Repo, store: ArtifactStore, jobId: string): Promise<ResumeFrom> {
    const checkpoint = await loadCheckpoint(repo, store, jobId);
    return !checkpoint ? "start" : checkpoint.stage === "understood" ? "reading" : "pages";
}

/** A new run of `job` with its inputs, from its newest checkpoint (resumeFrom). */
export async function resumeRun(repo: Repo, store: ArtifactStore, job: JobRow): Promise<{ jobId: string; status: string; from: ResumeFrom }> {
    const from = await resumeFrom(repo, store, job.id);
    const { startedBy: _s, ...kept } = job.options;
    const created = await repo.createJob(job.projectId, job.applicationId, { ...kept, resumeFrom: job.id });
    return { jobId: created.id, status: created.status, from };
}

/**
 * The newest checkpoint a stopped exploration can continue from: its own, else (it was itself a continue, stopped before it kept one) the one
 * it continued from, and so on.
 */
export async function loadCheckpoint(repo: Repo, store: ArtifactStore, jobId: string): Promise<ExploreCheckpoint | undefined> {
    let id: string | undefined = jobId;
    for (let i = 0; id && i < 20; i++) {
        const own = await ownCheckpoint(repo, store, id);
        if (own) return own;
        id = repo.getJob(id)?.options.resumeFrom;
    }
    return undefined;
}

async function ownCheckpoint(repo: Repo, store: ArtifactStore, jobId: string): Promise<ExploreCheckpoint | undefined> {
    const row = repo.db.get<{ path: string; pruned_at: string | null }>(`SELECT path, pruned_at FROM artifacts WHERE job_id = ? AND kind = ? ORDER BY created_at DESC, ${repo.db.dialect.insertionOrder()} DESC LIMIT 1`, jobId, CHECKPOINT_ARTIFACT);
    if (!row || row.pruned_at) return undefined;
    try {
        const parsed: unknown = JSON.parse((await store.getBytes(row.path)).toString("utf8"));
        return isCheckpoint(parsed) ? parsed : undefined;
    } catch {
        return undefined;
    }
}

/** A run still to start or under way: its own checkpoint and its `resumeFrom` one must stay. */
const LIVE_JOB = "('QUEUED','DISCOVERING','ANALYZING','PLANNING','GENERATING','VALIDATING')";

/**
 * Each checkpoint is a full copy of the explored application, so a project keeps only its newest one per agent (owner, 2026-11-29): once
 * `keptId` (the new checkpoint of `jobId`) is stored, the agent's older ones go. A queued or running run keeps its own checkpoint, and the
 * one it starts from (Retry/Continue) along its `resumeFrom` chain (loadCheckpoint walks it); `jobId`'s own earlier one goes. Never fails
 * the run: a checkpoint left over only takes space.
 */
export async function dropOlderCheckpoints(repo: Repo, store: ArtifactStore, projectId: string, jobId: string, keptId: string, keptPath: string): Promise<void> {
    const d = repo.db.dialect;
    const agentOf = (t: string) => `COALESCE(${d.jsonText(`${t}.options_json`, "agentId")}, '')`;
    try {
        const gone = repo.db.all<{ path: string }>(
            `WITH RECURSIVE kept(id) AS (
                SELECT q.id FROM generation_jobs q WHERE q.project_id = ? AND q.status IN ${LIVE_JOB}
                UNION SELECT ${d.jsonText("j.options_json", "resumeFrom")} FROM generation_jobs j JOIN kept k ON j.id = k.id
            )
            DELETE FROM artifacts WHERE project_id = ? AND kind = ? AND id <> ?
              AND (SELECT ${agentOf("o")} FROM generation_jobs o WHERE o.id = artifacts.job_id) = (SELECT ${agentOf("n")} FROM generation_jobs n WHERE n.id = ?)
              AND (job_id = ? OR job_id NOT IN (SELECT id FROM kept WHERE id IS NOT NULL))
            RETURNING path`,
            projectId,
            projectId,
            CHECKPOINT_ARTIFACT,
            keptId,
            jobId,
            jobId,
        );
        // The job's own earlier checkpoint shares the new one's file.
        for (const path of new Set(gone.map((g) => g.path))) if (path !== keptPath) await store.delete(path).catch(() => false);
    } catch {
        // Only space: the newest checkpoint is stored either way.
    }
}

/** The test idea a created test was written for (the engine keeps the scenario in its meta and the idea's id in its source). */
export const ideaOfTest = (t: { spec: { source?: { scenarioId?: unknown } }; generationMeta: Record<string, unknown> | null }): string | undefined => {
    const fromMeta = (t.generationMeta?.scenario as { scenarioId?: unknown } | undefined)?.scenarioId;
    const id = fromMeta ?? t.spec.source?.scenarioId;
    return typeof id === "string" && id ? id : undefined;
};

/** Every test the given creations made, as the engine carries them on (repo order: oldest first). Unreadable tests are left out. */
export function carriedTests(repo: Repo, projectId: string, jobIds: readonly string[]): CarriedTest[] {
    const out: CarriedTest[] = [];
    for (const jobId of jobIds) {
        for (const t of repo.listTests(projectId, { jobId })) {
            if (t.unreadable) continue;
            const scenario = ideaOfTest(t) ? (t.generationMeta?.scenario as Scenario | undefined) : undefined;
            out.push({ handle: { id: t.id, testId: t.testKey }, spec: t.spec, framework: t.framework, hasResult: t.validationStatus !== "PENDING" && t.validationStatus !== "VALIDATING", ...(scenario ? { scenario } : {}) });
        }
    }
    return out;
}

/**
 * The plan's ideas the given creations dealt with: written (a test exists) or decided against (the AI found it could not be written, which a
 * second try would decide again). An idea the stop came before, or one left for an AI limit, is neither: a continue writes it.
 */
export function ideasDealtWith(repo: Repo, projectId: string, jobIds: readonly string[]): Set<string> {
    const done = new Set<string>();
    for (const jobId of jobIds) {
        for (const t of repo.listTests(projectId, { jobId })) {
            const id = ideaOfTest(t);
            if (id) done.add(id);
        }
        for (const e of repo.listEvents(jobId, 0, 5000)) {
            if (e.kind !== "scenario_skipped" || !/could not be authored/.test(String(e.message))) continue;
            const id = (e.data as { scenarioId?: unknown } | null)?.scenarioId ?? /^([A-Z]+-\d+)\b/.exec(String(e.message))?.[1];
            if (typeof id === "string") done.add(id);
        }
    }
    return done;
}
