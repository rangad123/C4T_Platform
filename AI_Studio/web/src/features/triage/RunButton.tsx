import "./bug-page.css";
import { Play, RotateCcw, Square } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ApiError } from "../../api";
import { Button } from "../../components/ui";
import { duration, plural } from "../../lib/format";
import { routes } from "../../lib/router";
import { triageApi } from "./api";
import type { Run, TriageSummary } from "./types";

const POLL_MS = 2000;
const NO_RUN_PERMISSION = "You may not run AI triage in this project.";
const NOTHING_NEW = "No new or changed bugs to analyse.";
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

/** "Run AI triage (N new)": starts a run on the person's own AI key, follows it every 2 s (with Stop), and tells the dashboard when it ends. */
export function RunButton({ projectId, summary, onFinished }: { projectId: string; summary: TriageSummary; onFinished: () => void }) {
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
    const why = !summary.can.run ? NO_RUN_PERMISSION : n === 0 && !going ? NOTHING_NEW : undefined;
    const blocked = refusal ?? (run?.status === "blocked" || run?.status === "failed" ? { text: run.message ?? "The last run stopped.", keys: run.status === "blocked" } : null);
    const open = summary.openBugs;
    const allWhy = !summary.can.run ? NO_RUN_PERMISSION : open === 0 ? NOTHING_OPEN : undefined;
    const pct = run && run.total > 0 ? Math.round((run.done / run.total) * 100) : 0;
    return (
        <div className="triage-run" data-testid="triage-run">
            <Button variant="primary" icon={Play} loading={starting || going} disabled={!!why} tip={why} onClick={() => void start()}>
                {`Run AI triage (${n} new)`}
            </Button>
            {!going &&
                (confirmAll ? (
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
                ) : (
                    <Button icon={RotateCcw} disabled={!!allWhy || starting} tip={allWhy ?? "Analyses every open bug again, also those already analysed."} onClick={() => setConfirmAll(true)}>
                        Re-analyse all bugs
                    </Button>
                ))}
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
            {!going && run?.status === "done" && (
                <p className="t-meta">
                    {`Last run analysed ${run.done} of ${plural(run.total, "bug")}`}
                    {run.failed > 0 ? `, ${run.failed} failed` : ""}
                </p>
            )}
            {/* A run that took only RUN_CAP of the bugs says how many are left. */}
            {(going || run?.status === "done") && run && run.total > 0 && run.message && <p className="t-meta">{run.message}</p>}
            {!going && run?.status === "stopped" && <p className="t-meta">{run.message}</p>}
            {!going && run && run.status !== "blocked" && run.finishedAt && (
                <p className="t-meta" data-testid="run-facts">
                    {runFacts(run)}
                </p>
            )}
            {blocked && (
                <p className="error-text" role="alert">
                    {blocked.text} {blocked.keys && <a href={routes.aiKeys}>Open Settings, AI keys</a>}
                </p>
            )}
        </div>
    );
}
