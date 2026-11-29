/**
 * The runner's reconnect grace before the checks (PF5): a runner that dropped for a moment between Run and the start gets the same wait as
 * the wait for it to take the run (explore-dispatch.ts, AGENT_NO_AGENT_GRACE_SECONDS). Only after the grace do the checks say
 * "Runner connected: missing" and the run does not start.
 */
export interface RunnerWatch {
    ownRunner(ownerId: string | null | undefined, projectId: string): { online?: boolean } | undefined | null;
    limits: { noAgentGraceMs: number };
    clock: () => number;
}

const POLL_MS = 1_000;

const pause = (ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve) => {
        if (signal.aborted) return resolve();
        const t = setTimeout(done, ms);
        function done() {
            clearTimeout(t);
            signal.removeEventListener("abort", done);
            resolve();
        }
        signal.addEventListener("abort", done, { once: true });
    });

/** Runs waiting for their runner right now, across this process: each holds a dispatch slot while it waits. */
let waiting = 0;
/** At most this many of `slots` dispatch slots may wait for a runner at once (2 of the default 8), so other projects' runs keep starting. */
export const maxRunnerWaits = (slots: number): number => Math.max(1, Math.floor(slots / 4));

/**
 * Waits while the starter's runner is set up but offline, up to the grace; true when it is online (or there is nothing to wait for: no
 * runner set up is not a dropped connection), false when the grace ran out, the run was stopped, or `maxWaiting` runs are waiting already
 * (then the checks run at once and say "Runner connected: missing", as after the grace).
 */
export async function waitForRunner(
    svc: RunnerWatch | undefined,
    ownerId: string | null,
    projectId: string,
    signal: AbortSignal,
    sleep: (ms: number, signal: AbortSignal) => Promise<void> = pause,
    maxWaiting = Number.POSITIVE_INFINITY,
): Promise<boolean> {
    if (!svc) return true;
    const own = svc.ownRunner(ownerId, projectId);
    if (!own || own.online) return true;
    if (waiting >= maxWaiting) return false;
    waiting++;
    try {
        const until = svc.clock() + svc.limits.noAgentGraceMs;
        for (;;) {
            const now = svc.ownRunner(ownerId, projectId);
            if (!now || now.online) return true;
            if (signal.aborted || svc.clock() >= until) return false;
            await sleep(Math.min(POLL_MS, until - svc.clock()), signal);
        }
    } finally {
        waiting--;
    }
}
