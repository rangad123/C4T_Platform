import { useEffect, useState } from "react";
import { Badge } from "../../components/ui";
import { cleanReason, describeApiError } from "../../lib/labels";
import { routes } from "../../lib/router";
import { api, ApiError } from "../../api";


export type Phase = { kind: "queued" } | { kind: "running" } | { kind: "passed" } | { kind: "failed"; reason: string } | { kind: "broken"; reason: string } | { kind: "held"; reason: string } | { kind: "unread"; reason: string };

const FINAL = ["COMPLETED", "PARTIALLY_COMPLETED", "FAILED"];

/**
 * Follow the run `jobId` of test `testId` until it ends, handing each state to `onPhase`. A look that fails is said ("unread") and
 * tried again a little later: one network blip must not end the following while the run goes on unseen. A 404 or 403 (the run was
 * deleted, or access to it was lost) will not change on a retry, so it ends the following as "broken". Returns a stop function.
 */
export function followCodeRun(jobId: string, testId: string, onPhase: (p: Phase) => void, everyMs = 1500): () => void {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
        try {
            const job = await api<{ status: string; error: string | null }>(`/test-generation/${jobId}`);
            if (cancelled) return;
            if (FINAL.includes(job.status)) {
                const t = await api<{ validationStatus: string; validationReason: string | null }>(`/tests/${testId}`);
                if (cancelled) return;
                if (job.status === "FAILED" && /^Nothing ran: /.test(job.error ?? "")) onPhase({ kind: "held", reason: job.error! });
                else if (job.status === "FAILED" && job.error) onPhase({ kind: "broken", reason: job.error ?? "The run could not finish." });
                else if (t.validationStatus === "VALIDATED") onPhase({ kind: "passed" });
                else onPhase({ kind: "failed", reason: cleanReason(t.validationReason) || job.error || "The script did not pass." });
                return;
            }
            onPhase({ kind: job.status === "QUEUED" ? "queued" : "running" });
            timer = setTimeout(() => void tick(), everyMs);
        } catch (e) {
            if (cancelled) return;
            if (e instanceof ApiError && (e.status === 404 || e.status === 403)) return onPhase({ kind: "broken", reason: describeApiError(e) });
            onPhase({ kind: "unread", reason: describeApiError(e) });
            timer = setTimeout(() => void tick(), everyMs * 4);
        }
    };
    void tick();
    return () => {
        cancelled = true;
        clearTimeout(timer);
    };
}

/** What happened to the run started by a save: queued, running, then passed or failed. A null job id means nothing was started, and says why. */
export function RunStatus({ testId, jobId, note }: { testId: string; jobId: string | null; note?: string }) {
    const [phase, setPhase] = useState<Phase>({ kind: "queued" });

    useEffect(() => {
        if (!jobId) return;
        setPhase({ kind: "queued" });
        return followCodeRun(jobId, testId, setPhase);
    }, [jobId, testId]);

    if (!jobId) {
        return (
            <p className="code-run" role="status" data-testid="run-status">
                <Badge tone="neutral">Not run</Badge>
                <span>Not run: {note || "the script was saved, but no run was started."}</span>
                <a href={routes.test(testId)}>Open the test</a>
            </p>
        );
    }
    const badge =
        phase.kind === "passed" ? <Badge tone="success">Passed</Badge> : phase.kind === "failed" ? <Badge tone="danger">Did not pass</Badge> : phase.kind === "broken" ? <Badge tone="warning">Run stopped</Badge> : phase.kind === "held" ? <Badge tone="neutral">Nothing ran</Badge> : phase.kind === "unread" ? <Badge tone="warning">Not checked</Badge> : phase.kind === "queued" ? <Badge tone="info">Queued</Badge> : <Badge tone="info">Running</Badge>;
    const text =
        phase.kind === "passed" ? (note ? "The approved version ran and passed." : "The saved script ran and passed.") : phase.kind === "failed" ? phase.reason : phase.kind === "broken" || phase.kind === "held" ? phase.reason : phase.kind === "unread" ? `The run could not be checked: ${phase.reason} Trying again.` : phase.kind === "queued" ? "Waiting for the run to start." : "Running your script now.";
    return (
        <p className="code-run" role="status" data-testid="run-status">
            {badge}
            <span>
                {text}
                {note ? ` ${note}` : ""}
            </span>
            <a href={routes.test(testId)}>Open the test</a>
        </p>
    );
}
