/**
 * What a going AI triage run is doing now (run.ts writes it, store.ts `latestRun` reads it): the bugs being worked on, each with its step,
 * and the last problem in plain words. Never the bug's text beyond its title, a provider's own words or a key.
 *
 * shortcut: kept in this process's memory, as one process runs the loop; after a restart a going run shows only its stored counts. Move
 * to triage_runs if runs ever move to a separate worker.
 */
export type LiveStep = "comparing" | "analysing";

export interface LiveRun {
    working: { bugId: string; ref: string; title: string; step: LiveStep }[];
    problem: string | null;
}

const runs = new Map<string, LiveRun>();
const TITLE_MAX = 80;

export const liveRun = (runId: string): LiveRun | null => runs.get(runId) ?? null;

export function liveStart(runId: string): LiveRun {
    const live: LiveRun = { working: [], problem: null };
    runs.set(runId, live);
    return live;
}

export const liveEnd = (runId: string): void => void runs.delete(runId);

export function liveWorking(live: LiveRun, bug: { bugId: string; ref: string; title: string }, step: LiveStep | null): void {
    live.working = live.working.filter((w) => w.bugId !== bug.bugId);
    const title = bug.title.length > TITLE_MAX ? `${bug.title.slice(0, TITLE_MAX - 3)}...` : bug.title;
    if (step) live.working.push({ ...bug, title, step });
}
