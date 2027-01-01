import "./bug-page.css";
import { MoreHorizontal, Play, RotateCcw, Square } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ApiError } from "../../api";
import { Button, Disclosure, Menu, MenuItem } from "../../components/ui";
import { duration, plural } from "../../lib/format";
import { routes } from "../../lib/router";
import { triageApi } from "./api";
import type { Run, TriageSummary } from "./types";

const POLL_MS = 2000;
const NO_RUN_PERMISSION = "You may not run AI triage in this project.";
const NOTHING_OPEN = "No open bugs to analyse.";
/** The most bugs one run analyses (src/platform/triage/run.ts RUN_CAP). */
const RUN_CAP = 200;
const STEP_WORDS = { comparing: "Comparing with possible duplicates", analysing: "Analysing" } as const;

/** "Model x, 1 min 5 s" while going; "Model x, took 2 min 0 s, 12,345 tokens" afterwards. */
function runFacts(run: Run): string {
    const ms = (run.finishedAt ? Date.parse(run.finishedAt) : Date.now()) - Date.parse(run.startedAt);
    const tokens = (run.inputTokens ?? 0) + (run.outputTokens ?? 0);
    return [
        run.model && `Model ${run.model}`,
        Number.isFinite(ms) && (run.finishedAt ? `took ${duration(Math.max(0, ms))}` : `${duration(Math.max(0, ms))} so far`),
        run.finishedAt && tokens > 0 && `${tokens.toLocaleString()} tokens`,
    ]
        .filter(Boolean)
        .join(", ");
}

/**
 * The dashboard's actions: one main one, the page's others (children), and a menu for the rare ones. "Run AI triage (N new)" is the main
 * one while bugs are new or changed, else `next`. A run uses the person's own AI key; it is followed every 2 s (with Stop), and the
 * dashboard is told when it ends.
 */
export function RunButton({ projectId, summary, onFinished, next, children, menu }: { projectId: string; summary: TriageSummary; onFinished: () => void; next?: ReactNode; children?: ReactNode; menu?: (close: () => void) => ReactNode }) {
    const [run, setRun] = useState<Run | null>(summary.run);
    const [starting, setStarting] = useState(false);
    const [stopping, setStopping] = useState(false);
    const [refusal, setRefusal] = useState<{ text: string; keys: boolean } | null>(null);
    const [confirmAll, setConfirmAll] = useState(false);
    const finished = useRef(onFinished);
    finished.current = onFinished;
    useEffect(() => setRun(summary.run), [summary.run?.id, summary.run?.status]); // eslint-disable-line react-hooks/exhaustive-deps

    const going = run?.status === "running";
    useEffect(() => {
        if (!going) return;
        let stop = false;
        let timer: number | undefined;
        const look = async () => {
            try {
                const latest = (await triageApi.latestRun(projectId)).run;
                if (stop) return;
                setRun(latest);
                if (latest?.status !== "running") return finished.current();
            } catch {
                // A failed look keeps following the run.
            }
            if (!stop) timer = window.setTimeout(look, POLL_MS);
        };
        timer = window.setTimeout(look, POLL_MS);
        return () => {
            stop = true;
            clearTimeout(timer);
        };
    }, [going, projectId]);

    const start = async (all = false) => {
        setStarting(true);
        setRefusal(null);
        setConfirmAll(false);
        try {
            const started = (await triageApi.startRun(projectId, all)).run;
            setRun(started);
            if (started.status !== "running") finished.current();
        } catch (e) {
            setRefusal({ text: (e as Error).message, keys: e instanceof ApiError && e.status === 422 });
        } finally {
            setStarting(false);
        }
    };

    const stop = async (runId: string) => {
        setStopping(true);
        setRefusal(null);
        try {
            setRun((await triageApi.stopRun(projectId, runId)).run);
            finished.current();
        } catch (e) {
            setRefusal({ text: (e as Error).message, keys: false });
        } finally {
            setStopping(false);
        }
    };

    const n = summary.newOrChanged;
    const blocked = refusal ?? (run?.status === "blocked" || run?.status === "failed" ? { text: run.message ?? "The last run stopped.", keys: run.status === "blocked" } : null);
    const open = summary.openBugs;
    const allWhy = !summary.can.run ? NO_RUN_PERMISSION : open === 0 ? NOTHING_OPEN : undefined;
    const pct = run && run.total > 0 ? Math.round((run.done / run.total) * 100) : 0;
    const ended = run && !going && run.status !== "blocked" && run.finishedAt ? run : null;
    const facts = ended && runFacts(ended);
    const result = ended?.status === "done" ? `Last run analysed ${ended.done} of ${plural(ended.total, "bug")}${ended.failed > 0 ? `, ${ended.failed} failed` : ""}` : "About the last run";
    const offerRun = starting || going || (n > 0 && (summary.can.run || !next));
    return (
        <div className="triage-run" data-testid="triage-run">
            <div className="row" data-testid="quick-actions">
                {offerRun ? (
                    <Button variant="primary" icon={Play} loading={starting || going} disabled={!summary.can.run} tip={summary.can.run ? undefined : NO_RUN_PERMISSION} onClick={() => void start()}>
                        {`Run AI triage (${n} new)`}
                    </Button>
                ) : (
                    next
                )}
                {children}
                {!going && (
                    <Menu label="More" icon={MoreHorizontal}>
                        {(close) => (
                            <>
                                <MenuItem
                                    icon={RotateCcw}
                                    disabled={!!allWhy || starting}
                                    description={allWhy ?? "Every open bug again, also those already analysed."}
                                    onClick={() => {
                                        close();
                                        setConfirmAll(true);
                                    }}
                                >
                                    Re-analyse all bugs
                                </MenuItem>
                                {menu?.(close)}
                            </>
                        )}
                    </Menu>
                )}
            </div>
            {!going && confirmAll && (
                <div className="stack-sm" role="group" aria-label="Re-analyse all bugs">
                    <p className="t-meta">
                        {open > RUN_CAP
                            ? `The AI analyses the ${RUN_CAP} open bugs analysed longest ago, of ${open.toLocaleString()}, again with its current instructions. Press again for the rest. Values a person set or accepted stay.`
                            : `The AI analyses all ${plural(open, "open bug")} again with its current instructions. Values a person set or accepted stay.`}
                    </p>
                    <div className="row">
                        <Button variant="primary" size="sm" loading={starting} onClick={() => void start(true)}>
                            Re-analyse all
                        </Button>
                        <Button size="sm" onClick={() => setConfirmAll(false)}>
                            Cancel
                        </Button>
                    </div>
                </div>
            )}
            {going && run && (
                <>
                    <div className="bar" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label="AI triage progress">
                        <span style={{ width: `${pct}%` }} />
                    </div>
                    <div className="run-line">
                        <p className="t-meta" aria-live="polite">
                            {`Analysed ${run.done} of ${plural(run.total, "bug")}`}
                            {run.failed > 0 ? `, ${run.failed} failed` : ""}
                        </p>
                        {summary.can.run && (
                            <Button size="sm" icon={Square} loading={stopping} tip="Ends the run. Bugs analysed so far keep their results." onClick={() => void stop(run.id)}>
                                Stop
                            </Button>
                        )}
                    </div>
                    <p className="t-meta" data-testid="run-facts">{runFacts(run)}</p>
                    {run.live && run.live.working.length > 0 && (
                        <ul className="run-now" aria-label="Working on now">
                            {run.live.working.map((w) => (
                                <li key={w.ref}>
                                    <span>
                                        <span className="mono">{w.ref}</span> {w.title}
                                    </span>
                                    <span className="t-meta">{STEP_WORDS[w.step]}</span>
                                </li>
                            ))}
                        </ul>
                    )}
                    {run.live?.problem && <p className="t-meta run-problem">{`Last problem: ${run.live.problem}`}</p>}
                </>
            )}
            {/* A run that took only RUN_CAP of the bugs says how many are left. */}
            {(going || run?.status === "done") && run && run.total > 0 && run.message && <p className="t-meta">{run.message}</p>}
            {!going && run?.status === "stopped" && <p className="t-meta">{run.message}</p>}
            {blocked && (
                <p className="error-text" role="alert">
                    {blocked.text} {blocked.keys && <a href={routes.aiKeys}>Open Settings, AI keys</a>}
                </p>
            )}
            {facts && (
                <Disclosure label={result}>
                    <p className="t-meta" data-testid="run-facts">
                        {facts}
                    </p>
                </Disclosure>
            )}
        </div>
    );
}
