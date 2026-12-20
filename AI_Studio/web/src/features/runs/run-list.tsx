import { ChevronDown } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api, type Job } from "../../api";
import { Button, Callout } from "../../components/ui";
import { useFetch } from "../../lib/hooks";
import { describeApiError, isActive } from "../../lib/labels";
import { mergeRuns } from "./run-text";

/** Runs shown at first and loaded by each "Show older runs": a project's history grows by every scheduled run. */
export const RUNS_PAGE = 200;

/**
 * A run list (`path`: the project's runs, or an agent's): the newest RUNS_PAGE runs, then older pages on `showOlder`. While a run goes
 * it asks every 3 s for the runs not finished only (`?active=1`); each answer is laid over the list as it arrives, so the newest answer
 * wins. A run shown as going that is not in that answer has ended: the newest page is read again for how it ended.
 */
export function useRunList<T extends Job = Job>(path: string) {
    const first = useFetch<T[]>(`${path}?limit=${RUNS_PAGE}`);
    const [list, setList] = useState<T[]>();
    const [older, setOlder] = useState<{ more: boolean; loading: boolean; error?: string }>({ more: true, loading: false });
    useEffect(() => {
        setList(undefined);
        setOlder({ more: true, loading: false });
    }, [path]);
    useEffect(() => {
        if (first.data) setList((l) => mergeRuns(l ?? [], first.data!));
    }, [first.data]);
    const runs = list ?? first.data;
    const going = Boolean(runs?.some((j) => isActive(j.status)));
    const live = useFetch<T[]>(going ? `${path}?active=1` : null, () => 3000);
    const shown = useRef(runs);
    shown.current = runs;
    const { reload: reloadFirst } = first;
    useEffect(() => {
        const now = live.data;
        if (!now) return;
        if (shown.current?.some((j) => isActive(j.status) && !now.some((l) => l.jobId === j.jobId))) void reloadFirst();
        setList((l) => l && mergeRuns(l, now));
    }, [live.data, reloadFirst]);

    const showOlder = async () => {
        setOlder((o) => ({ ...o, loading: true, error: undefined }));
        try {
            // Every run shown is also on the server, newest first, so the next page starts after as many as are shown.
            const page = await api<T[]>(`${path}?limit=${RUNS_PAGE}&offset=${runs?.length ?? 0}`);
            setList((l) => mergeRuns(l ?? [], page));
            setOlder({ more: page.length === RUNS_PAGE, loading: false });
        } catch (e) {
            setOlder((o) => ({ ...o, loading: false, error: describeApiError(e) }));
        }
    };
    return {
        data: runs,
        error: first.error,
        loading: first.loading,
        // While a run goes, a look again (the live stream) asks only for the runs not finished; one that ended then reads the newest page.
        reload: () => (going ? live.reload() : first.reload()),
        /** True while older runs may be left to load. */
        hasOlder: Boolean(first.data && first.data.length === RUNS_PAGE && older.more),
        showOlder,
        loadingOlder: older.loading,
        olderError: older.error,
    };
}

/** "Show older runs" under a run list, while older runs are left to load. */
export function OlderRuns({ list }: { list: Pick<ReturnType<typeof useRunList>, "hasOlder" | "showOlder" | "loadingOlder" | "olderError"> }) {
    return (
        <>
            {list.olderError && (
                <Callout tone="danger" title="We couldn’t load older runs">
                    {list.olderError}
                </Callout>
            )}
            {list.hasOlder && (
                <div className="row">
                    <Button icon={ChevronDown} loading={list.loadingOlder} onClick={() => void list.showOlder()} tip={`Loads the ${RUNS_PAGE} runs before the oldest one shown.`} data-testid="show-older-runs">
                        Show older runs
                    </Button>
                </div>
            )}
        </>
    );
}
