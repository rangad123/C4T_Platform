/**
 * The in-process loop that triages queued Azure DevOps work items (store.ts): every POLL_MS it claims due rows with a lease, at most
 * CONCURRENCY at once, and hands each to process.ts. A failure Azure DevOps or the AI says may pass is tried again with backoff
 * (30 s × 2^n, or what Azure DevOps asked), at most MAX_ATTEMPTS times; then the row and the work item show Failed. Rows live in the
 * database, so a restart carries on. Started by main.ts (never in tests unless a test starts it); `runOnce` is for tests.
 */
import { classifyLlmError } from "../../engine/llm/errors.js";
import { TriageAiAnswerError } from "../triage/ai.js";
import { LEASE_MS, MAX_ATTEMPTS, type AdoItem, type AdoConnection } from "./store.js";
import { AdoLeaseLost, AdoTriageFailure, markFailed, triageWorkItem, type AdoDeps, type AdoLease } from "./process.js";
import { AdoError } from "./types.js";

export const POLL_MS = 3000;
export const CONCURRENCY = 2;
export const BACKOFF_MS = 30_000;

/** What happened, in plain words for the row: never Azure DevOps' or the provider's own text (it may quote the bug). */
function failureOf(e: unknown): { retry: boolean; words: string; cls: string; retryAfterMs?: number } {
    if (e instanceof AdoTriageFailure) return { retry: false, words: e.message, cls: "no_retry" };
    if (e instanceof AdoError) {
        const words = e.status === 401 || e.status === 403 ? "Azure DevOps refused the personal access token, or it lacks the Work Items (Read & write) scope." : `Azure DevOps answered ${e.status ?? "with no answer"}.`;
        // 412: a person saved the work item twice while it was written; the next attempt reads it afresh.
        return { retry: e.retryable || e.status === 412, words, cls: `ado_${e.status ?? "network"}`, ...(e.retryAfterMs !== undefined ? { retryAfterMs: e.retryAfterMs } : {}) };
    }
    if (e instanceof TriageAiAnswerError) return { retry: true, words: "The AI's answer was not in the expected form.", cls: "ai_answer" };
    const c = classifyLlmError(e);
    // A refused key or no credit does not get better by waiting.
    if (c.cls === "auth" || c.cls === "credit") return { retry: false, words: "The AI key of the person who connected Azure DevOps was refused or has no credit.", cls: `ai_${c.cls}` };
    return { retry: true, words: "The AI could not be reached.", cls: `ai_${c.cls}` };
}

export interface AdoWorker {
    start(): void;
    stop(): Promise<void>;
    /** Claims and triages every due row once (CONCURRENCY at a time), for tests. */
    runOnce(): Promise<void>;
}

export function createAdoWorker(deps: AdoDeps, o: { pollMs?: number } = {}): AdoWorker {
    const running = new Set<Promise<void>>();
    let timer: NodeJS.Timeout | undefined;
    let stopped = true;

    const failOnItem = (tag: string, connection: AdoConnection, workItemId: number) =>
        markFailed(deps, connection, workItemId).catch(() => console.warn(`${tag}: the Failed status could not be written to the work item`));

    const work = async (row: AdoItem & { claimedAt: string; connection: AdoConnection }) => {
        const started = Date.now();
        const tag = `[azure-devops] work item ${row.workItemId} (connection ${row.connectionId})`;
        // Every write of the row names this worker's claim, so a worker whose lease ran out changes nothing. The writes go one after another,
        // so the lease beat below never changes the claim while another write is on its way.
        let claim = row.claimedAt;
        let writes: Promise<unknown> = Promise.resolve();
        const held = <T>(write: () => Promise<T>): Promise<T> => {
            const next = writes.catch(() => undefined).then(write);
            writes = next;
            return next;
        };
        const lease: AdoLease = {
            saved: row.result,
            attemptKey: row.attemptKey,
            renew: () =>
                held(async () => {
                    const next = await deps.store.renew(row.id, claim);
                    if (!next) throw new AdoLeaseLost();
                    claim = next;
                }),
            save: (result) =>
                held(async () => {
                    if (!(await deps.store.progress(row.id, claim, result))) throw new AdoLeaseLost();
                }),
        };
        // The lease is renewed while the triage goes, AI calls included (one may take minutes): only a process that died lets the next poll
        // take the row again (else a slow answer starts the same work item a second time, and after five such it is Failed).
        const beat = setInterval(() => void lease.renew().catch(() => undefined), LEASE_MS / 3);
        const lost = () => console.warn(`${tag}: another worker has taken it over; this attempt stops`);
        try {
            const r = await triageWorkItem(deps, row.connection, row.workItemId, lease);
            clearInterval(beat);
            // Nothing to keep for an item that is gone or not a Bug: a later delivery of a real one is queued afresh.
            if ("ignored" in r) await held(() => deps.store.forget(row.id, claim));
            else if (!(await held(() => deps.store.finish(row.id, claim, r.status, r.result)))) return lost();
            console.log(`${tag}: ${"ignored" in r ? `ignored (${r.ignored})` : r.status} in ${Date.now() - started} ms`);
        } catch (e) {
            clearInterval(beat);
            if (e instanceof AdoLeaseLost) return lost();
            const f = failureOf(e);
            if (f.retry && row.attempts < MAX_ATTEMPTS) {
                const delay = Math.max(BACKOFF_MS * 2 ** (row.attempts - 1), f.retryAfterMs ?? 0);
                if (!(await held(() => deps.store.retryLater(row.id, claim, delay, f.words)))) return lost();
                console.warn(`${tag}: attempt ${row.attempts} failed (${f.cls}), trying again in ${Math.round(delay / 1000)} s`);
                return;
            }
            if (!(await held(() => deps.store.finish(row.id, claim, "Failed", null, f.words)))) return lost();
            console.warn(`${tag}: Failed after ${row.attempts} attempt(s) (${f.cls})`);
            await failOnItem(tag, row.connection, row.workItemId);
        }
    };

    /** Keeps a started job in `running` until it ends; its error is logged, never thrown. */
    const track = (job: Promise<unknown>) => {
        const p: Promise<void> = job
            .then(() => undefined)
            .catch((e) => console.error("[azure-devops] the queue could not be updated:", e instanceof Error ? e.message : e))
            .finally(() => running.delete(p));
        running.add(p);
    };

    /** Starts claimed rows until CONCURRENCY are going or none is due. */
    const fill = async () => {
        // Rows whose process died on their last attempt: Failed in the queue and, best effort, on the work item.
        for (const lost of await deps.store.failLost()) {
            const tag = `[azure-devops] work item ${lost.workItemId} (connection ${lost.connection.id})`;
            console.warn(`${tag}: Failed, its last attempt stopped without finishing`);
            track(failOnItem(tag, lost.connection, lost.workItemId));
        }
        while (running.size < CONCURRENCY) {
            const row = await deps.store.claimNext();
            if (!row) return;
            track(work(row));
        }
    };

    const tick = async () => {
        if (stopped) return;
        await fill().catch((e) => console.error("[azure-devops] claiming work failed:", e instanceof Error ? e.message : e));
        if (!stopped) timer = setTimeout(() => void tick(), o.pollMs ?? POLL_MS).unref();
    };

    return {
        start() {
            if (!stopped) return;
            stopped = false;
            void tick();
        },
        async stop() {
            stopped = true;
            clearTimeout(timer);
            await Promise.all(running);
        },
        async runOnce() {
            for (;;) {
                await fill();
                if (!running.size) return;
                await Promise.race(running);
            }
        },
    };
}
