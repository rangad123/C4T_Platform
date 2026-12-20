/**
 * The project's shared knowledge and what its runs reused (knowledge-cache Phase 3, PHASE_3_DESIGN.md §3.1–§3.2):
 *
 *   GET  /api/projects/:id/knowledge → { status, summary, pages, pagesMore, activity, byAgent, duplicatesPrevented, cacheSavings? }
 *   POST /api/projects/:id/knowledge/refresh { pageKey? } → { marked }
 *
 * The GET answers every member with the same rows (page_knowledge has no person column; site memory, events and jobs are the project's).
 * It never returns structure, probes, endpoints, fingerprints or access hashes; a page refused for one sign-in names no account.
 * `cacheSavings` (AI calls avoided, provider prompt-cache tokens and their money estimates, reuse-metrics.ts) is a cost field: the shared
 * filter (auth/cost-hiding.ts) removes it for anyone without `ai_studio.usage.view`, and it is not even built for them.
 *
 * The POST marks one page (every access context's row of it) or every page stale with "refresh asked on <date>" (no person named), so the
 * next run of any agent looks at it again. It starts no run. An unknown page key is a 404; an archived project is refused by the access hook.
 */
import { z } from "zod";
import { actorOf } from "../auth/access.js";
import { hidesCost } from "../auth/cost-hiding.js";
import { jobBelongsTo } from "../testing-agents/workspace.js";
import { HttpError } from "../http/http-error.js";
import { KnowledgeStore } from "./store.js";
import { latestMemory } from "./memory-store.js";
import type { JobRow } from "../repo.js";
import { TERMINAL_STATES } from "../repo.js";
import type { Db } from "../db/db.js";
import { cacheSavingsOf, knowledgeStatusOf, refreshReason, REUSE_LINE_KINDS, reuseLineOf, type ReuseEvent, type UsageTotals } from "./reuse-metrics.js";
import { AGENT_IDS, agentById, type AgentId } from "../testing-agents/agents.js";
import { usageStoreFor } from "../ai/usage-store.js";
import type { RouteCtx } from "../routes/types.js";

export const WINDOW_DAYS = 30;
const MAX_PAGES = 200;
const MAX_ACTIVITY = 10;
export const UNKNOWN_PAGE = "This page is not in the project's knowledge.";

/** The events a reuse line, the activity and the savings read (reuse-metrics.ts). */
const KINDS = [...REUSE_LINE_KINDS, "response_cache_summary"];

/** At most this many events are read per request; past it the oldest are left out, so the newest runs always have theirs. */
const MAX_EVENTS = 50_000;

/** The reuse events of some jobs, or of a project's jobs created since a time, by job and in the order they were written. */
export function reuseEventsByJob(db: Pick<Db, "all">, of: { jobIds: string[] } | { projectId: string; since: string }, kinds: readonly string[]): Map<string, ReuseEvent[]> {
    const byJob = new Map<string, ReuseEvent[]>();
    if ("jobIds" in of && !of.jobIds.length) return byJob;
    const [where, params] = "jobIds" in of ? [`e.job_id IN (${of.jobIds.map(() => "?").join(",")})`, of.jobIds] : ["j.project_id = ? AND j.created_at >= ?", [of.projectId, of.since]];
    const rows = db.all<{ job_id: string; kind: string; stage: string; data_json: string | null; created_at: string }>(
        `SELECT e.job_id, e.kind, e.stage, e.data_json, e.created_at FROM agent_events e JOIN generation_jobs j ON j.id = e.job_id
         WHERE ${where} AND e.kind IN (${kinds.map(() => "?").join(",")}) ORDER BY e.id DESC LIMIT ${MAX_EVENTS}`,
        ...params,
        ...kinds,
    );
    for (const r of rows.reverse()) {
        let data: unknown = {};
        try {
            data = JSON.parse(r.data_json ?? "{}");
        } catch {
            /* a damaged row counts as no data */
        }
        const list = byJob.get(r.job_id) ?? (byJob.set(r.job_id, []), byJob.get(r.job_id)!);
        list.push({ kind: r.kind, stage: r.stage, data, createdAt: r.created_at });
    }
    return byJob;
}

/** The agent a run belongs to: its own agent id, else the first agent whose run it is (a combined run of earlier releases). */
export function agentOfJob(job: Pick<JobRow, "options">): AgentId | undefined {
    if (job.options.agentId && (AGENT_IDS as readonly string[]).includes(job.options.agentId)) return job.options.agentId as AgentId;
    return AGENT_IDS.find((a) => jobBelongsTo(job, a));
}

export function registerProjectKnowledgeRoutes(ctx: RouteCtx): void {
    const { app, repo, p } = ctx;

    app.get("/api/projects/:id/knowledge", async (req) => {
        const { id } = req.params as { id: string };
        ctx.project(id);
        const store = new KnowledgeStore(repo.db.sql);
        const counts = await store.counts(id);
        const all = await store.pageList(id);
        const since = new Date(Date.now() - WINDOW_DAYS * 86_400_000);
        // Only the window's runs: a project's whole history is read in 0.4–0.7 s on SQLite, which blocks the server.
        const jobs = repo.listJobs(id, { since: since.toISOString() });
        const jobById = new Map(jobs.map((j) => [j.id, j]));
        const agentLabel = (jobId: string | null | undefined) => {
            const j = jobId ? (jobById.get(jobId) ?? repo.getJob(jobId)) : undefined;
            const a = j ? agentOfJob(j) : undefined;
            return { agentId: a ?? null, agentName: a ? agentById(a)!.name : null };
        };

        const byJob = reuseEventsByJob(repo.db, { projectId: id, since: since.toISOString() }, KINDS);

        // Newest first (listJobs order); a job is in the window when it was created in it.
        const activity = [];
        for (const j of jobs) {
            if (activity.length >= MAX_ACTIVITY) break;
            const line = reuseLineOf(byJob.get(j.id) ?? []);
            if (line) activity.push({ at: j.finishedAt ?? j.startedAt ?? j.createdAt, jobId: j.id, ...agentLabel(j.id), line });
        }
        // Each agent's newest finished run: one LIMIT 1 read per agent for the runs that name it; a run that names none (an older or a
        // code project's run, agentOfJob) counts from the window's runs.
        // shortcut: such an unnamed run older than WINDOW_DAYS is left out; read them too if older code-project runs should show here.
        const finished = `status IN (${TERMINAL_STATES.map(() => "?").join(",")})`;
        const newest = new Map<AgentId, JobRow>();
        for (const j of jobs) {
            const a = TERMINAL_STATES.includes(j.status) ? agentOfJob(j) : undefined;
            if (a && !newest.has(a)) newest.set(a, j);
        }
        for (const a of AGENT_IDS) {
            const r = repo.db.get<{ id: string }>(
                `SELECT id FROM generation_jobs WHERE project_id = ? AND ${repo.db.dialect.jsonText("options_json", "agentId")} = ? AND ${finished} ORDER BY created_at DESC, ${repo.db.dialect.insertionOrder()} DESC LIMIT 1`,
                id,
                a,
                ...TERMINAL_STATES,
            );
            const j = r && (jobById.get(r.id) ?? repo.getJob(r.id));
            const had = newest.get(a);
            if (j && (!had || j.createdAt > had.createdAt)) newest.set(a, j);
        }
        const byAgent = [...newest]
            .sort(([, x], [, y]) => (x.createdAt < y.createdAt ? 1 : x.createdAt > y.createdAt ? -1 : 0))
            .map(([a, j]) => ({ agentId: a, agentName: agentById(a)!.name, jobId: j.id, at: j.finishedAt ?? j.createdAt, line: reuseLineOf(byJob.get(j.id) ?? []) ?? "Nothing was reused on this run." }));
        const duplicatesPrevented = [...byJob.values()].reduce((n, es) => n + es.filter((e) => e.kind === "discovery_wait").length, 0);

        const memory = latestMemory(repo.db, id);
        const updatedBy = counts.updatedByJob && (jobById.has(counts.updatedByJob) || repo.getJob(counts.updatedByJob)) ? { ...agentLabel(counts.updatedByJob), jobId: counts.updatedByJob } : null;
        const answer: Record<string, unknown> = {
            status: knowledgeStatusOf(counts),
            summary: {
                pages: counts.pages,
                routes: counts.routes,
                understood: memory ? memory.knowledge.pages.length : 0,
                reusable: counts.reusable,
                fresh: counts.fresh,
                stale: counts.stale,
                staleBy: counts.staleBy,
                signedIn: counts.signedIn,
                visitor: counts.visitor,
                updatedAt: counts.updatedAt,
                updatedBy,
            },
            pages: all.slice(0, MAX_PAGES),
            pagesMore: Math.max(0, all.length - MAX_PAGES),
            activity,
            byAgent,
            duplicatesPrevented,
        };

        if (!hidesCost(actorOf(req))) {
            const rows = repo.db
                .all<{ model: string; owner: string | null; calls: number | null; cc: number | null; i: number | null; o: number | null; cr: number | null; cw: number | null; si: number | null; so: number | null }>(
                    `SELECT model, billing_owner AS owner, SUM(calls) AS calls, SUM(cached_calls) AS cc, SUM(input_tokens) AS i, SUM(output_tokens) AS o, SUM(cache_read_tokens) AS cr,
                            SUM(cache_write_tokens) AS cw, SUM(saved_input_tokens) AS si, SUM(saved_output_tokens) AS so
                     FROM ai_usage WHERE project_id = ? AND day >= ? GROUP BY model, billing_owner`,
                    id,
                    since.toISOString().slice(0, 10),
                )
                .map(
                    (r): UsageTotals => ({
                        model: r.model,
                        billingOwner: r.owner ?? "crowd4test",
                        calls: Number(r.calls ?? 0),
                        cachedCalls: Number(r.cc ?? 0),
                        inputTokens: Number(r.i ?? 0),
                        outputTokens: Number(r.o ?? 0),
                        cacheReadTokens: Number(r.cr ?? 0),
                        cacheWriteTokens: Number(r.cw ?? 0),
                        savedInputTokens: Number(r.si ?? 0),
                        savedOutputTokens: Number(r.so ?? 0),
                    }),
                );
            const summaries = [...byJob.values()].flat().filter((e) => e.kind === "response_cache_summary");
            const total = (k: "lookups" | "misses") => (summaries.length ? summaries.reduce((n, e) => n + (Number((e.data as Record<string, unknown> | null)?.[k]) || 0), 0) : null);
            answer.cacheSavings = cacheSavingsOf(rows, usageStoreFor(repo.db, p.config).prices(), { lookups: total("lookups"), misses: total("misses") });
        }
        return answer;
    });

    app.post("/api/projects/:id/knowledge/refresh", async (req) => {
        const { id } = req.params as { id: string };
        ctx.project(id);
        const { pageKey } = z.object({ pageKey: z.string().min(1).max(4000).optional() }).strict().parse(req.body ?? {});
        const store = new KnowledgeStore(repo.db.sql);
        if (pageKey && !(await repo.db.sql.get("SELECT 1 AS x FROM page_knowledge WHERE project_id = ? AND page_key = ? LIMIT 1", id, pageKey))) throw new HttpError(404, UNKNOWN_PAGE);
        return { marked: await store.refresh(id, pageKey ? { pageKey } : {}, refreshReason(new Date())) };
    });
}
