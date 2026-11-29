/**
 * The claim that keeps two runs from exploring the same site, under the same sign-in, at once (DESIGN.md §7). One row per
 * project and key in `knowledge_claims` (slot 77). A claim has no lease of its own: it is live while its holder job is
 * DISCOVERING with an unexpired job lease (`generation_jobs.lease_until`, renewed by the job's heartbeat). So a crash or a lost
 * lease expires it, a cancel, a failure or the end of discovery ends it, and there is no timer and no release call. It is
 * taken the way `claimNextJob` takes a job: insert-or-nothing, then compare-and-swap on the old holder, so the API process and
 * the worker process (two connections) never both get it.
 */
import type { EngineEvent } from "../engine/context.js";
import type { AccessContext } from "./knowledge-store.js";
import type { Sql } from "./sql.js";

export const discoveryClaimKey = (origin: string, access: AccessContext): string => `discover:web:${origin}:${access}`;

/** Takes `key` for `jobId` when it is free, already this job's, or held by a job that is no longer live. */
export async function tryClaim(sql: Sql, projectId: string, key: string, jobId: string, nowMs = Date.now()): Promise<{ acquired: true } | { acquired: false; holderJobId: string }> {
    const at = new Date(nowMs).toISOString();
    // Two rounds: the row can vanish between the insert and the read (its holder job was deleted, the FK cascade).
    for (let round = 0; round < 2; round++) {
        const ins = await sql.run("INSERT INTO knowledge_claims (project_id, claim_key, job_id, claimed_at) VALUES (?,?,?,?) ON CONFLICT (project_id, claim_key) DO NOTHING", projectId, key, jobId, at);
        if (ins.changes > 0) return { acquired: true };
        const h = await sql.get<{ job_id: string; status: string | null; lease_until: number | string | null }>(
            "SELECT c.job_id, j.status, j.lease_until FROM knowledge_claims c LEFT JOIN generation_jobs j ON j.id = c.job_id WHERE c.project_id = ? AND c.claim_key = ?",
            projectId,
            key,
        );
        if (!h) continue;
        if (h.job_id === jobId) return { acquired: true };
        if (h.status === "DISCOVERING" && Number(h.lease_until) >= nowMs) return { acquired: false, holderJobId: h.job_id };
        // The holder is not live: take over only if it is still that holder (another taker may have won in between).
        const cas = await sql.run("UPDATE knowledge_claims SET job_id = ?, claimed_at = ? WHERE project_id = ? AND claim_key = ? AND job_id = ?", jobId, at, projectId, key, h.job_id);
        if (cas.changes > 0) return { acquired: true };
        const winner = await sql.get<{ job_id: string }>("SELECT job_id FROM knowledge_claims WHERE project_id = ? AND claim_key = ?", projectId, key);
        if (winner) return winner.job_id === jobId ? { acquired: true } : { acquired: false, holderJobId: winner.job_id };
    }
    // The row kept vanishing: someone keeps deleting holder jobs. Report it as held by nobody we can name; the caller polls again.
    return { acquired: false, holderJobId: "" };
}

/** Waits while another live job holds `key`, then takes it. Throws the signal's reason when aborted while waiting. */
export async function claimDiscovery(
    sql: Sql,
    o: { projectId: string; key: string; jobId: string; signal: AbortSignal; emit: (e: EngineEvent) => void; pollMs?: number; now?: () => number },
): Promise<{ waitedMs: number; waitedFor?: string }> {
    const now = o.now ?? Date.now;
    const started = now();
    let waitedFor: string | undefined;
    for (;;) {
        o.signal.throwIfAborted();
        const r = await tryClaim(sql, o.projectId, o.key, o.jobId, now());
        if (r.acquired) return waitedFor === undefined ? { waitedMs: now() - started } : { waitedMs: now() - started, waitedFor };
        if (waitedFor === undefined)
            o.emit({
                stage: "discovery",
                kind: "discovery_wait",
                message: "Another run is exploring this site; waiting so its pages are reused",
                data: { holderJobId: r.holderJobId },
            });
        waitedFor = r.holderJobId;
        await pause(o.pollMs ?? 5000, o.signal);
    }
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        const done = () => {
            clearTimeout(t);
            reject(signal.reason);
        };
        const t = setTimeout(() => {
            signal.removeEventListener("abort", done);
            resolve();
        }, ms);
        signal.addEventListener("abort", done, { once: true });
    });
}
