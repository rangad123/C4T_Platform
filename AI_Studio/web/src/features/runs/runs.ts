/**
 * Run control hooks: which run is going now, and one run read test by test and kept fresh. The shapes and sentences live in run-text.ts.
 */
import { useEffect, useRef, useSyncExternalStore } from "react";
import { api, type Job } from "../../api.js";
import { useFetch, type Fetched } from "../../lib/hooks.js";
import { isActive } from "../../lib/labels.js";
import { useJobStream, type JobStream } from "../../lib/stream.js";
import type { RunAnswer } from "./run-text.js";

export * from "./run-text.js";

// ── following runs ───────────────────────────────────────────────────────────

const EVENT = "aitp:runs-changed";

/**
 * Tell the run strips and menus on this page that a run was started or stopped, so they look again at once. `started`: the run just
 * started here; the strips follow it even when it ends before they look (a one-step test can finish in under a second).
 */
export const announceRunsChanged = (started?: string): void => void window.dispatchEvent(new CustomEvent(EVENT, { detail: started }));

/** Calls `on` (keep it stable, e.g. a state setter) with the id of each run started on this page. */
export function useRunStarted(on: (jobId: string) => void): void {
    useEffect(() => {
        const l = (e: Event) => {
            const id = (e as CustomEvent<string | undefined>).detail;
            if (id) on(id);
        };
        window.addEventListener(EVENT, l);
        return () => window.removeEventListener(EVENT, l);
    }, [on]);
}

/**
 * One shared lookup per project for "which run is going now": every Run control and strip on a page reads the same answer, so a page
 * with three of them asks the platform once. It looks again when a run is started or stopped here, when the tab comes back, and every
 * few seconds while a run goes. Nothing runs while nothing is listening.
 */
interface ActiveStore {
    subscribe(l: () => void): () => void;
    get(): Job | undefined;
    load(): Promise<void>;
}
const activeStores = new Map<string, ActiveStore>();
export function activeStoreFor(projectId: string): ActiveStore {
    const known = activeStores.get(projectId);
    if (known) return known;
    let job: Job | undefined;
    const listeners = new Set<() => void>();
    let timer: number | undefined;
    let flying: Promise<void> | undefined;
    let queued: Promise<void> | undefined;
    const load = (): Promise<void> => {
        // A look already on its way may have been asked before what this ask wants to see (a run just started): exactly one more look
        // follows it, and every ask made meanwhile shares that one. No ask is dropped, and nothing extra runs when nobody asked.
        if (flying) {
            queued ??= flying.then(() => {
                queued = undefined;
                return load();
            });
            return queued;
        }
        // Only the runs not finished yet: a project's whole history would be read every few seconds while a run goes.
        flying = api<Job[]>(`/projects/${projectId}/jobs?active=1`)
            .then((list) => {
                // A findings verification is not a run: it holds no Run back (the server queues the run, repo.ts claimNextJob) and gets no strip.
                const now = list.find((j) => isActive(j.status) && j.mode !== "verify");
                // Only a change is announced: the same answer again must not re-draw every page that listens.
                if (now?.jobId !== job?.jobId || now?.status !== job?.status) {
                    job = now;
                    listeners.forEach((l) => l());
                }
                clearTimeout(timer);
                timer = listeners.size && now ? window.setTimeout(() => void load(), 3000) : undefined;
            })
            .catch(() => {
                // A failed look keeps the last answer, so look again (later) while a run was going: else "a run is going" stays for good.
                clearTimeout(timer);
                timer = listeners.size && job ? window.setTimeout(() => void load(), 6000) : undefined;
            })
            .finally(() => {
                flying = undefined;
            });
        return flying;
    };
    const again = () => void load();
    const visible = () => !document.hidden && again();
    const store: ActiveStore = {
        get: () => job,
        load,
        subscribe(l) {
            listeners.add(l);
            if (listeners.size === 1) {
                window.addEventListener(EVENT, again);
                document.addEventListener("visibilitychange", visible);
                void load();
            }
            return () => {
                listeners.delete(l);
                if (listeners.size === 0) {
                    clearTimeout(timer);
                    timer = undefined;
                    window.removeEventListener(EVENT, again);
                    document.removeEventListener("visibilitychange", visible);
                    job = undefined;
                }
            };
        },
    };
    activeStores.set(projectId, store);
    return store;
}

/** The project's run that is going now, if any (see activeStoreFor). */
export function useActiveRun(projectId: string): { job: Job | undefined; reload: () => Promise<void> } {
    const store = activeStoreFor(projectId);
    const job = useSyncExternalStore(store.subscribe, store.get);
    return { job, reload: store.load };
}

/**
 * One run, test by test, kept fresh. While the live connection works it asks again whenever the platform says something changed (at
 * most about once a second) and checks every few seconds as a safety net; without it, it polls every couple of seconds, as the other pages do.
 * `shared`: the job's live stream the page already has open (JobProgress). It is used instead of opening a second one: each stream holds
 * one of the browser's six connections to the server, and a few tabs with two each left none for loading a page.
 */
export function useRunAnswer(projectId: string, jobId: string | null, following: boolean, shared?: JobStream): Fetched<RunAnswer> & { stream: JobStream } {
    const live = useRef(false);
    const answer = useFetch<RunAnswer>(jobId ? `/projects/${projectId}/runs/${jobId}` : null, (d) => (d === undefined || d.active ? (live.current ? 6000 : 2500) : null));
    const own = useJobStream(jobId, !shared && (following || Boolean(answer.data?.active)), () => void answer.reload());
    const stream = shared ?? own;
    live.current = stream.live;
    const reload = useRef(answer.reload);
    reload.current = answer.reload;
    const marker = `${stream.events.length}/${stream.job?.status ?? ""}/${stream.job?.counters.testsValidated ?? 0}/${stream.job?.counters.testsFailedValidation ?? 0}`;
    useEffect(() => {
        if (marker === "0//0/0") return;
        const t = window.setTimeout(() => void reload.current(), 700);
        return () => clearTimeout(t);
    }, [marker]);
    return { ...answer, stream };
}

