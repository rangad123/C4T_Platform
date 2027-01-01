/**
 * Results back on the pull request (Phase 6, G2), only when the project's switch is on (code_repos.feedback): the one sticky comment the
 * CLI already writes (cli/github-comment.ts, the same body), and a check on the head commit after a deploy trigger's run of it
 * (postRunFeedback). Before any run, the comment carries only
 * the tests chosen for the change (`selection`, code-host/pr-impact.ts) and no check is posted: there is no verdict yet. GitHub lets only GitHub Apps create check
 * runs, so with the connection's personal access token a refused check run falls back to a commit status with the same verdict.
 * Never throws: a refusal or a network problem comes back as a warning without the token.
 */
import { postStickyComment, type CommentOutcome } from "../../cli/github-comment.js";
import { categorize, evaluateGate, REPORT_SCHEMA_VERSION, summarize, type CiReport, type CiTest } from "../../cli/model.js";
import { COMMENT_MARKER, headline, renderMarkdown } from "../../cli/render.js";
import { redactText } from "../../shared/redact-text.js";
import type { Platform } from "../bootstrap.js";
import { trackerRequest, TrackerError } from "../issues/http.js";
import { dismissedInJob } from "../quality/quarantine-service.js";
import type { RunSummary } from "../quality/trends.js";
import type { JobRow } from "../repo.js";
import { leftOutTests } from "../runs/run-view.js";
import { SecretBox } from "../secrets/secrets.js";
import { SHA } from "./github.js";
import { CodeHostStore } from "./store.js";

const CHECK_NAME = "AI Studio";

export type CheckOutcome = { posted: "check_run" | "status" } | { posted: false; warning: string };
export type FeedbackOutcome = { skipped: string } | { comment: CommentOutcome; check?: CheckOutcome };

const why = (e: unknown) => (e instanceof Error ? e.message : String(e));

export async function postPrFeedback(store: CodeHostStore, projectId: string, f: { pr: number; headSha: string; report?: CiReport; selection?: string }): Promise<FeedbackOutcome> {
    if (!Number.isInteger(f.pr) || f.pr < 1 || !SHA.test(f.headSha) || !(f.report || f.selection)) return { skipped: "No pull request number or head commit to report on." };
    const t = store.feedbackTarget(projectId);
    if (!t) return { skipped: "Pull request feedback is off for this project." };
    const body = [f.report ? renderMarkdown(f.report, { comment: true }) : COMMENT_MARKER, f.selection].filter(Boolean).join("\n");
    const comment = await postStickyComment({ ...t, pr: f.pr }, body);
    if (!f.report) return { comment };
    const report = f.report;

    const base = `${t.apiUrl}/repos/${encodeURIComponent(t.owner)}/${encodeURIComponent(t.repo)}`;
    const post = (path: string, payload: unknown) =>
        trackerRequest({ method: "POST", url: `${base}${path}`, authorization: `Bearer ${t.token}`, headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" }, body: payload, service: "GitHub" });
    const passed = report.gate.passed;
    const title = headline(report);
    let check: CheckOutcome;
    try {
        await post("/check-runs", { name: CHECK_NAME, head_sha: f.headSha, status: "completed", conclusion: passed ? "success" : "failure", output: { title, summary: body.slice(0, 60_000) } });
        check = { posted: "check_run" };
    } catch (e) {
        if (!(e instanceof TrackerError && (e.code === "forbidden" || e.code === "not_found"))) check = { posted: false, warning: `Could not post the check: ${why(e)}` };
        else
            try {
                await post(`/statuses/${f.headSha}`, { state: passed ? "success" : "failure", context: CHECK_NAME, description: title.slice(0, 140) });
                check = { posted: "status" };
            } catch (e2) {
                check = { posted: false, warning: `Could not post the check: ${why(e2)}` };
            }
    }
    return { comment, check };
}

/**
 * After a deploy trigger's run whose `commit` is a pull request's head (schedule-services.ts onJobFinished): the run's verdict goes back
 * to that pull request as the comment and the check. The verdict is the deploy trigger's own: a test that failed or needs review fails
 * it, quarantined tests decide nothing, and a run that ended in an error fails. Undefined when the run is not of a pull request's head.
 */
export async function postRunFeedback(p: Platform, job: JobRow, summary: RunSummary): Promise<FeedbackOutcome | undefined> {
    const commit = job.options.trigger === "deploy" ? job.options.deploy?.commit?.toLowerCase() : undefined;
    // A trigger's commit may be the short hash: at least 7 characters of the head commit (as the pull request line matches it, trends.ts).
    if (!commit || !/^[0-9a-f]{7,64}$/.test(commit)) return undefined;
    const ev = p.db.get<{ pr: number | string; head_sha: string }>("SELECT pr, head_sha FROM pr_events WHERE project_id = ? AND queued = 'impact' AND head_sha LIKE ? ORDER BY received_at DESC LIMIT 1", job.projectId, `${commit}%`);
    if (!ev) return undefined;
    // A problem a person marked not a bug counts as passed, as in the JUnit file.
    const dismissed = new Map(dismissedInJob(p.repo, job).map((r) => [r.id, r.reason]));
    const tests: CiTest[] = summary.results.map((r) => ({
        id: r.id,
        testId: r.key,
        title: r.title,
        suite: "",
        kind: "",
        type: "",
        priority: "",
        outcome: r.s === "p" || dismissed.has(r.id) ? "passed" : r.s === "r" ? "finding" : "failed",
        validation: r.s === "p" ? "VALIDATED" : r.s === "r" ? "NEEDS_REVIEW" : "FAILED_VALIDATION",
        ...(r.why ? { reason: redactText(r.why, 600) } : {}),
        ...(dismissed.has(r.id) ? { notABug: { reason: redactText(dismissed.get(r.id)!, 600) } } : {}),
        ...(r.s === "r" && !dismissed.has(r.id) ? { severity: r.sev ?? "medium", category: categorize(r.why) } : {}),
        ...(r.q ? { quarantine: { reason: "In quarantine: it runs but decides nothing.", expiresAt: "" } } : {}),
        durationMs: 0,
        attempts: 1,
        evidence: [],
    }));
    // A test held because a shared part it uses changed after approval did not run: it fails the check, as it fails the trigger's status.
    for (const t of leftOutTests(p.repo, job)) if (t.held) tests.push({ id: t.id, testId: t.testId, title: t.title, suite: "", kind: "", type: "", priority: "", outcome: "not_run", validation: "PENDING", reason: t.why, heldBack: true, durationMs: 0, attempts: 0, evidence: [] });
    const gate = evaluateGate(tests, "low", true);
    if (job.status === "FAILED") gate.reasons.push(`The run ended with an error: ${redactText(job.error ?? "unknown error", 300)}`);
    const passed = gate.reasons.length === 0;
    const report: CiReport = {
        schemaVersion: REPORT_SCHEMA_VERSION,
        tool: { name: "ai-test", version: "platform" },
        generatedAt: summary.finishedAt,
        mode: "remote-rerun",
        target: String(p.repo.getLatestApplicationPublic(job.projectId)?.url ?? "(project's saved address)"),
        project: { name: String(p.repo.getProject(job.projectId)?.name ?? job.projectId), id: job.projectId },
        durationMs: summary.durationMs ?? 0,
        summary: summarize(tests),
        gate: { ...gate, passed, exitCode: passed ? 0 : 1 },
        tests,
    };
    const store = new CodeHostStore(p.db, new SecretBox(p.config.dataDir, p.config.SECRET_KEY));
    const out = await postPrFeedback(store, job.projectId, { pr: Number(ev.pr), headSha: ev.head_sha, report });
    if ("comment" in out && out.check?.posted === false) console.warn(`[code-host] run ${job.id.slice(0, 8)}: ${out.check.warning}`);
    return out;
}
