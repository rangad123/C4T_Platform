import { useCallback, useEffect, useRef, useState } from "react";
import { api, onSessionEndedChange, sessionHasEnded, type PlatformConfig } from "../api.js";
import { useEmbedded } from "./embedded.js";

export interface Fetched<T> {
    data: T | undefined;
    error: Error | undefined;
    /** True only for the very first load of `path` (not for background refreshes). */
    loading: boolean;
    reload: () => Promise<void>;
}

/**
 * The next poll's delay: what `pollMs` says of the last good answer, made longer after failed looks in a row (2, 4, then 8 times) so a
 * server that is down is not asked every few seconds. Null or undefined: no more polling.
 */
export function pollDelay<T>(pollMs: ((data: T | undefined) => number | null) | undefined, last: T | undefined, fails: number): number | null | undefined {
    const d = pollMs?.(last);
    return d === null || d === undefined ? d : d * Math.min(2 ** fails, 8);
}

const refreshers = new Set<(under: string) => void>();
/** Something on this page changed what these addresses answer: every read whose path starts with `under` asks again, its old answer shown until then. */
export function refreshUnder(under: string): void {
    for (const r of [...refreshers]) r(under);
}

/**
 * The fetch-and-poll loop of `useFetch`. Only the newest look counts: a reload made while a poll is still out would otherwise be
 * overwritten by the older, slower answer, and each such pair would leave a second polling chain running.
 */
export function startPolling<T>(path: string, pollMs: () => ((data: T | undefined) => number | null) | undefined, onData: (d: T) => void, onError: (e: Error) => void): { run: () => Promise<void>; stop: () => void; wake: () => void } {
    let cancelled = false;
    let timer: number | undefined;
    let looks = 0;
    let out = 0;
    // While the sign-in has ended (features/auth/AuthGate.tsx) a poll waits, and goes on once the person is back.
    let paused = false;
    let last: T | undefined;
    let fails = 0;
    const schedule = () => {
        const delay = pollDelay(pollMs(), last, fails);
        if (delay === null || delay === undefined) return;
        timer = window.setTimeout(() => {
            timer = undefined;
            if (sessionHasEnded()) paused = true;
            else void run();
        }, delay);
    };
    const resume = onSessionEndedChange((ended) => {
        if (!ended && paused) {
            paused = false;
            void run();
        }
    });
    const run = async () => {
        clearTimeout(timer);
        timer = undefined;
        const mine = ++looks;
        out++;
        try {
            const d = await api<T>(path).finally(() => out--);
            if (cancelled || mine !== looks) return;
            last = d;
            fails = 0;
            onData(d);
            schedule();
        } catch (e) {
            if (cancelled || mine !== looks) return;
            onError(e as Error);
            // One failed look must not end the polling: it goes on as the last answer said (a run going keeps being followed).
            fails++;
            schedule();
        }
    };
    const again = (under: string) => void (path.startsWith(under) && run());
    refreshers.add(again);
    return {
        run,
        // The poll's rule may depend on more than its own answer (a run another read says is going): once that rule asks for looks again,
        // a chain that had stopped goes on. Nothing happens while a look is out or one is already planned.
        wake: () => {
            if (!cancelled && !paused && out === 0 && timer === undefined) schedule();
        },
        stop: () => {
            cancelled = true;
            clearTimeout(timer);
            resume();
            refreshers.delete(again);
        },
    };
}

/**
 * Fetch `path` (null = skip). With `pollMs`, fetch again after the returned delay; return null to stop
 * (e.g. once a job has finished). A failed background refresh keeps the data already on screen.
 */
export function useFetch<T>(path: string | null, pollMs?: (data: T | undefined) => number | null): Fetched<T> {
    const [state, setState] = useState<{ data?: T; error?: Error; loading: boolean }>({ loading: path !== null });
    const pollRef = useRef(pollMs);
    pollRef.current = pollMs;
    const runRef = useRef<() => Promise<void>>();
    const wakeRef = useRef<() => void>();

    useEffect(() => {
        if (path === null) {
            setState({ loading: false });
            return;
        }
        setState({ loading: true });
        const poller = startPolling<T>(path, () => pollRef.current, (d) => setState({ data: d, loading: false }), (e) => setState((s) => (s.data !== undefined ? s : { error: e, loading: false })));
        runRef.current = poller.run;
        wakeRef.current = poller.wake;
        void poller.run();
        return () => {
            poller.stop();
            runRef.current = undefined;
            wakeRef.current = undefined;
        };
    }, [path]);
    // A rule that turns on from outside its own answer (the outcome of a run that the runs read, answering later, says is going).
    const wants = path !== null && pollMs !== undefined && pollMs(state.data) !== null;
    useEffect(() => {
        if (wants) wakeRef.current?.();
    }, [wants]);

    const reload = useCallback(async () => {
        await runRef.current?.();
    }, []);
    return { data: state.data, error: state.error, loading: state.loading, reload };
}

/**
 * Run `onFinish` once when `active` flips from true to false (e.g. an analysis completes).
 * Polling stops the moment a job is no longer active, so data fetched just before that moment can be
 * stale; callers use this to refresh once more with the final state.
 */
export function useOnFinish(active: boolean, onFinish: () => void): void {
    const was = useRef(active);
    const cb = useRef(onFinish);
    cb.current = onFinish;
    useEffect(() => {
        if (was.current && !active) cb.current();
        was.current = active;
    }, [active]);
}

let configPromise: Promise<PlatformConfig> | undefined;
/**
 * Read the server's capabilities once per page load and hand them to `set`. A failed read is tried again every few seconds while
 * someone waits: without that, a page that waits for them (Explore your phone app) shows its loading bars for good.
 */
export function followConfig(set: (c: PlatformConfig) => void, retryMs = 3000): () => void {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const look = () => {
        configPromise ??= api<PlatformConfig>("/config");
        configPromise.then(
            (c) => !stopped && set(c),
            () => {
                configPromise = undefined;
                if (!stopped) timer = setTimeout(look, retryMs);
            },
        );
    };
    look();
    return () => {
        stopped = true;
        clearTimeout(timer);
    };
}

/** Server capabilities (AI configured, frameworks...). Fetched once per page load. */
export function useConfig(): PlatformConfig | undefined {
    const [cfg, setCfg] = useState<PlatformConfig>();
    useEffect(() => followConfig(setCfg), []);
    return cfg;
}

export function useDocumentTitle(title: string): void {
    const embedded = useEmbedded();
    useEffect(() => {
        // A section inside a hub leaves the title to the hub.
        if (embedded) return;
        document.title = title ? `${title} · AI Studio` : "AI Studio · Crowd4Test";
    }, [title, embedded]);
}

/**
 * A project's details changed on this page (for example its testing modes in Settings → General): every part showing that project
 * asks again, so the tab bar and headers follow at once instead of on the next page load.
 */
const PROJECT_CHANGED = "aitp:project-changed";
export function announceProjectChanged(id: string): void {
    window.dispatchEvent(new CustomEvent(PROJECT_CHANGED, { detail: id }));
}
export function useProjectChanged(id: string, reload: () => unknown): void {
    const ref = useRef(reload);
    ref.current = reload;
    useEffect(() => {
        const on = (e: Event) => {
            if ((e as CustomEvent<string>).detail === id) void ref.current();
        };
        window.addEventListener(PROJECT_CHANGED, on);
        return () => window.removeEventListener(PROJECT_CHANGED, on);
    }, [id]);
}

/**
 * Fetch `path` every few seconds while the page is visible. Polling stops when the tab is hidden and
 * picks up again, with an immediate refresh, when it is shown.
 */
export function usePolled<T>(path: string | null, everyMs = 5000): Fetched<T> {
    const f = useFetch<T>(path, () => (document.hidden ? null : everyMs));
    const { reload } = f;
    useEffect(() => {
        const on = () => {
            if (!document.hidden && !sessionHasEnded()) void reload();
        };
        document.addEventListener("visibilitychange", on);
        return () => document.removeEventListener("visibilitychange", on);
    }, [reload]);
    return f;
}
