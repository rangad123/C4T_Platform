import { RotateCcw } from "lucide-react";
import { useState } from "react";
import { api, type Job } from "../../api";
import { Button, Callout } from "../../components/ui";
import { describeApiError, failedStage, friendlyError, isActive, retryNote } from "../../lib/labels";
import { useFetch } from "../../lib/hooks";
import { go, routes } from "../../lib/router";
import { useHere } from "../auth/project-access";
import { runStatusOf } from "./workspace";

/**
 * A failed run of a Workspace agent: where it stopped, why in plain words, the journeys that could not become test scripts (when the run
 * says), what to do next, and Retry (POST /projects/:id/workspace/:agentId/runs/:jobId/retry), which opens the new run. Nothing otherwise.
 */
export function RunFailed({ projectId, agentId, job, title = "This run failed", onStarted }: { projectId: string; agentId: string; job: Job; title?: string; onStarted?: () => void }) {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const isFailed = runStatusOf(job) === "failed" && !!job.error;
    const keeps = useFetch<{ from: "pages" | "reading" | "start" }>(isFailed ? `/projects/${projectId}/workspace/${agentId}/runs/${job.jobId}/retry` : null);
    // Retry starts a run (tests.generate): a person who may not is told why instead of a press the server refuses.
    const noRetry = useHere(projectId).why("ai_studio.tests.generate");
    if (!isFailed) return null;
    const why = friendlyError(job.error);
    const stage = failedStage(job);
    const journeys = job.progress.journeys;
    const failed = journeys?.failed ?? [];
    async function retry() {
        setBusy(true);
        setError(null);
        try {
            const r = await api<{ jobId: string }>(`/projects/${projectId}/workspace/${agentId}/runs/${job.jobId}/retry`, { method: "POST" });
            go(routes.projectAgentRun(projectId, agentId, r.jobId));
            onStarted?.();
        } catch (e) {
            setError(describeApiError(e));
        } finally {
            setBusy(false);
        }
    }
    return (
        <div className="stack-sm" data-testid="run-failed">
            <Callout
                tone="danger"
                title={title}
                actions={
                    <>
                        <Button size="sm" variant="primary" icon={RotateCcw} loading={busy} disabled={Boolean(noRetry)} tip={noRetry} onClick={() => void retry()} data-testid="retry-run">
                            {busy ? "Retrying…" : "Retry"}
                        </Button>
                        {why.fix && <a href={why.fix.href}>{why.fix.label}</a>}
                    </>
                }
            >
                <span data-testid="agent-failed-why">
                    {stage ? `It stopped at ${stage}. ` : ""}
                    {why.title === "Something went wrong" ? "" : `${why.title}: `}{why.body}
                </span>{" "}
                <span className="t-secondary" data-testid="retry-note">
                    {retryNote(keeps.data?.from)}
                </span>
            </Callout>
            {failed.length > 0 && (
                <section className="card card-pad stack-sm" data-testid="failed-journeys">
                    <h3 className="t-card" style={{ margin: 0 }}>
                        {failed.length} of {journeys!.total} user journeys could not become test scripts
                    </h3>
                    <ul className="stack-sm" style={{ margin: 0, paddingLeft: 18 }}>
                        {failed.slice(0, 20).map((j) => (
                            <li key={j.scenarioId}>
                                <strong>{j.title}</strong>: {j.reason}
                            </li>
                        ))}
                    </ul>
                    {failed.length > 20 && <p className="t-meta">and {failed.length - 20} more.</p>}
                </section>
            )}
            {error && (
                <p className="t-secondary" role="alert" data-testid="retry-error">
                    {error}
                </p>
            )}
        </div>
    );
}

/** One run's page: the run read by its id (polled while it goes, so the failure shows the moment it ends), then RunFailed. */
export function RunFailedOf({ projectId, agentId, jobId, onStarted }: { projectId: string; agentId: string; jobId: string; onStarted?: () => void }) {
    const job = useFetch<Job>(`/test-generation/${encodeURIComponent(jobId)}`, (d) => (!d || isActive(d.status) ? 3000 : null));
    return job.data ? <RunFailed projectId={projectId} agentId={agentId} job={job.data} onStarted={onStarted} /> : null;
}
