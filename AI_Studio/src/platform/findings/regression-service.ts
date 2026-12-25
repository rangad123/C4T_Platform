/**
 * Regression intelligence (testing-engine Phase 6 X1, spec §6 item 4): a fix is linked to a finding, checked on the build that has it, and
 * the finding is Fixed only when that check passes. Never assumed fixed.
 *
 *  - Link: a pull request whose title or commit messages say "Fixes #n" (closes, resolves) for an issue filed from a finding
 *    (issue_links, issues/routes.ts), or a person's "Check the fix" on the finding (findings/routes.ts). A change that only touches
 *    where a finding happened is shown as such by the pull request's impact analysis (code-host/pr-impact.ts, reasons.findings): a
 *    suggestion, never a link, so it never starts a check.
 *  - Check: a verification job (mode "verify", job-runner.ts) runs the finding's test again through V1 (verify-service.ts attemptsOn: a
 *    fresh browser per attempt, a new account where one can be registered, no video), on the project's runner when its tests run there.
 *  - Fixed only when every attempt passes, and only while the test still has the check the finding failed (checkChanged). Otherwise the
 *    finding keeps its state, and its history says why ("Fix claimed — still reproduces").
 *  - A fixed finding's test joins the project's "Regression" suite (suite-store.ts) with its sourced check, and the tests of the finding's
 *    area are recommended (the selection preview: a recommendation only, nothing is selected or run).
 *  - Reopen: a later run in which a Fixed finding's test fails, or that finds it again, moves it back to Verification pending.
 * No AI calls.
 */
import { FINDING_STATES, STATE_LABEL, type FindingState } from "../../engine/findings/lifecycle.js";
import { HIDDEN, redactText } from "../../shared/redact-text.js";
import { VIEW_LIMITS, type Attempt } from "../../engine/findings/view.js";
import type { Platform } from "../bootstrap.js";
import { CandidateFindingStore, type CandidateFindingRecord } from "./candidate-finding-store.js";
import type { CodeHostStore } from "../code-host/store.js";
import { DEFAULT_JOB_OPTIONS, type JobOptions, type JobRow } from "../repo.js";
import { projectCoverage } from "../selection/facts.js";
import { previewSelection, readChanges, RECOMMENDATION_NOTE } from "../selection/preview.js";
import { SuiteStore } from "../runs/suite-store.js";
import { pastFindings } from "./past.js";
import { attemptsSetting, resetHookProblem, VERIFY_BUDGET, withinBudget } from "../../engine/findings/reproduce.js";
import { attemptsOn, verifyDepsOf, type VerifyDeps, type VerifyTest } from "./verify-service.js";

/** States a fix is checked from: a bug a person or the engine stands behind. */
export const FIX_STATES: readonly FindingState[] = ["confirmed", "classified", "reported", "needs_manual_review"];
export const REGRESSION_SUITE = "Regression";
export const STILL_REPRODUCES = "Fix claimed — still reproduces";

export type FixCheck = NonNullable<JobOptions["fixCheck"]>;

const REF = /\b(?:fix(?:e[sd])?|close[sd]?|resolve[sd]?)\b\s*:?\s*#(\d{1,9})\b/gi;

/** The issue numbers a text says it fixes ("Fixes #12", "closes #3"), as GitHub issue ids ("#12"). */
export function fixReferences(text: string): string[] {
    return [...new Set([...text.slice(0, 200_000).matchAll(REF)].map((m) => `#${Number(m[1])}`))];
}

/** The issue address is one of this repository's issues (GitHub numbers issues per repository). */
const sameRepo = (url: string, repo: { owner: string; repo: string }) => url.toLowerCase().includes(`/${repo.owner}/${repo.repo}/issues/`.toLowerCase());

/**
 * The findings a text links a fix to: the finding each GitHub issue it names was filed for (a test-level link: every finding of its test),
 * with their group mates, in a fixable state.
 */
export async function findingsFixedBy(p: Platform, projectId: string, text: string, repo?: { owner: string; repo: string }): Promise<CandidateFindingRecord[]> {
    const refs = fixReferences(text);
    if (!refs.length) return [];
    const links = p.db.all<{ test_case_id: string; finding_id: string | null; url: string }>(
        `SELECT l.test_case_id, l.finding_id, l.url FROM issue_links l JOIN test_cases t ON t.id = l.test_case_id WHERE t.project_id = ? AND l.provider = 'github' AND l.external_id IN (${refs.map(() => "?").join(",")})`,
        projectId,
        ...refs,
    );
    const ours = links.filter((l) => !repo || sameRepo(l.url, repo));
    const all = await new CandidateFindingStore(p.sql).inStates(projectId, FINDING_STATES);
    const named = all.filter((f) => ours.some((l) => (l.finding_id ? l.finding_id === f.id : f.testId === l.test_case_id)));
    const groups = new Set(named.map((f) => f.groupId).filter(Boolean));
    return all.filter((f) => (named.includes(f) || (f.groupId && groups.has(f.groupId))) && FIX_STATES.includes(f.state));
}

/**
 * Queues the check of a claimed fix: one verification job for the findings that can be checked, each with a history line. A finding not
 * in a fixable state, or without a test, is refused with why. Throws what creating the job throws (no runner online, for example).
 */
export async function claimFix(
    p: Platform,
    projectId: string,
    claim: FixCheck & { actor?: { id: string | null; label: string } },
): Promise<{ jobId?: string; refused: Array<{ id: string; why: string }> }> {
    const store = new CandidateFindingStore(p.sql);
    const ok: CandidateFindingRecord[] = [];
    const refused: Array<{ id: string; why: string }> = [];
    for (const id of [...new Set(claim.findingIds)]) {
        const f = await store.get(projectId, id);
        if (!f) refused.push({ id, why: "Finding not found." });
        else if (!FIX_STATES.includes(f.state)) refused.push({ id, why: `A fix is checked on a confirmed finding; this one is ${STATE_LABEL[f.state]}.` });
        else if (!f.testId || !p.repo.getTest(f.testId)) refused.push({ id, why: "This finding has no saved test to check the fix with." });
        else ok.push(f);
    }
    if (!ok.length) return { refused };
    const active = p.repo.listJobs(projectId, { active: true });
    if (claim.by === "issue") {
        // A deployment's claim has nobody to tell "try later": it queues behind a run still going (repo.ts claimNextJob keeps a
        // verification apart from every other job of the project). A second deployment of the same build joins the check already queued.
        const same = active.find((j) => j.options.fixCheck?.headSha === claim.headSha && ok.every((f) => j.options.fixCheck!.findingIds.includes(f.id)));
        if (same) return { jobId: same.id, refused };
    } else if (active[0]) {
        // A person's claim: one active job per project, as every run start; a second click or a run still going is answered at once.
        const busy = active[0];
        return { refused: [...refused, ...ok.map((f) => ({ id: f.id, why: `Run ${busy.id.slice(0, 8)} of this project is still ${busy.status.toLowerCase()}; check the fix when it has finished.` }))] };
    }
    const appId = p.repo.getLatestApplicationPublic(projectId)?.id as string | undefined;
    if (!appId) return { refused: [...refused, ...ok.map((f) => ({ id: f.id, why: "The project has no application to check the fix on." }))] };
    // A pull request's claim runs as the person whose run found the bug (their runner); a person's claim runs as that person (createJob).
    const startedBy = claim.by === "issue" ? p.repo.getJob(ok[0]!.lastJobId ?? ok[0]!.firstJobId ?? "")?.options.startedBy : undefined;
    const { actor, ...fixCheck } = claim;
    const job = await p.repo.createJob(projectId, appId, {
        ...DEFAULT_JOB_OPTIONS,
        mode: "verify",
        testIds: [...new Set(ok.map((f) => f.testId!))],
        fixCheck: { ...fixCheck, findingIds: ok.map((f) => f.id) },
        ...(startedBy ? { startedBy } : {}),
    });
    for (const f of ok) await store.note(projectId, f.id, { by: actor ? "person" : "engine", ...(actor ? { actor } : {}), reason: `Fix claimed by ${claim.source}: it is checked on the fixed build (verification run ${job.id.slice(0, 8)})${active[0] ? `, once run ${active[0].id.slice(0, 8)} has finished` : ""}.` });
    return { jobId: job.id, refused };
}

export interface FixOutcome {
    id: string;
    fixed: boolean;
    reason: string;
    /** Fixed only: the tests of the same area recommended next (none is run or selected). */
    related?: string[];
}

/** A verification job with a fix check: each finding's test runs again; Fixed only when every attempt passes. */
export async function checkFix(p: Platform, job: JobRow, o: { execute: VerifyDeps["execute"]; signal?: AbortSignal; ranOn?: string; emit?: VerifyDeps["emit"]; savedSignIn?: boolean }): Promise<FixOutcome[]> {
    const claim = job.options.fixCheck;
    if (!claim) return [];
    const store = new CandidateFindingStore(p.sql);
    const deps = { ...verifyDepsOf(p, job, { execute: o.execute, ...(o.ranOn ? { ranOn: o.ranOn } : {}), ...(o.emit ? { emit: o.emit } : {}) }), savedSignIn: o.savedSignIn === true };
    // As verification: the project's reset request before each attempt, when its address is allowed (else none, and the job says why).
    const resetWhy = deps.reset ? resetHookProblem(deps.reset.hook, deps.appUrl) : undefined;
    if (resetWhy) deps.emit(`The fix check does not reset the application: ${resetWhy}`, "warn");
    const reset = resetWhy ? undefined : deps.reset;
    const signal = o.signal ?? new AbortController().signal;
    const on = claim.headSha ? `on the build of ${claim.headSha.slice(0, 7)}` : "on the application as it is now";
    const out: FixOutcome[] = [];
    const note = async (f: CandidateFindingRecord, reason: string) => (await store.note(job.projectId, f.id, { by: "engine", reason }), out.push({ id: f.id, fixed: false, reason }));
    const ready: Array<{ f: CandidateFindingRecord; test: VerifyTest }> = [];
    for (const id of claim.findingIds) {
        const f = await store.get(job.projectId, id);
        if (!f || !FIX_STATES.includes(f.state)) {
            out.push({ id, fixed: false, reason: "It no longer waits for a fix check." });
            continue;
        }
        const test = f.testId ? deps.testOf(f.testId) : undefined;
        const changed = test && checkChanged(f, test.spec);
        if (!test) await note(f, `Fix claimed — not checked: its test no longer exists or cannot be run.`);
        else if (changed) await note(f, changed);
        else ready.push({ f, test });
    }
    const asked = attemptsSetting(deps.attempts);
    // The verification budget holds here too: at most so many findings, each for at most so long; the rest keep their state with why.
    const run = await withinBudget(ready, async ({ f, test }, each): Promise<void> => {
        let r: Awaited<ReturnType<typeof attemptsOn>>;
        try {
            r = await attemptsOn(deps, f, test, each, asked, reset);
        } catch (e) {
            if (each.aborted) throw e;
            return void (await note(f, `Fix claimed — not checked: ${redactText(e instanceof Error ? e.message.split("\n")[0]! : String(e), 600)}`));
        }
        const n = r.tried.length;
        if (n === 0) return void (await note(f, `Fix claimed — not checked: no attempt ran ${on}.`));
        // Still reproduces only when an attempt failed on the application's answer; a crash, a skip or the test's own step checked nothing.
        const appFailed = r.verdict.classification.reproduced.same;
        // A failure at another step than the check the bug failed is another problem: that check did not fail again (it never ran, or passed).
        const bugStep = bugCheckOf(f)?.at;
        const elsewhere = [...new Set(r.tried.filter((a) => a.outcome === "failed" && !a.stepFault && !a.environment).map((a) => a.failedStep))];
        if (appFailed > 0 && bugStep !== undefined && elsewhere.length && elsewhere.every((s) => s !== undefined && s !== bugStep))
            return void (await note(f, `Fix claimed — not checked: the attempts failed at step ${elsewhere.join(", ")} ${on}, not at the check the bug failed (step ${bugStep}), so they do not show whether the bug is gone. ${r.verdict.reason}`));
        if (appFailed > 0) return void (await note(f, `${STILL_REPRODUCES}: it failed the same way in ${appFailed} of ${n} attempts ${on} (${claim.source}). ${r.verdict.reason}`));
        if (r.tried.some((a) => a.outcome !== "passed")) return void (await note(f, `Fix claimed — not checked: ${r.verdict.reason}`));
        // Never assumed fixed: every asked attempt ran, on clean state (leftovers on the shared account can make a pass as well as a failure).
        if (n < asked) return void (await note(f, `Fix claimed — not checked: only ${n} of ${asked} attempts ran ${on}.`));
        if (!r.account.clean) return void (await note(f, `Fix claimed — not checked on clean state: it passed in ${n} of ${n} attempts, but ${r.account.note}.`));
        const reason = `Fixed: it passed in ${n} of ${n} attempts (${r.account.note}) ${on}, after the fix ${claim.source} claimed.`;
        await store.transition(job.projectId, f.id, { to: "fixed", by: "engine", reason });
        // Its issue links stay, resolved: the test no longer expects the failure (job-runner.ts knownBugsOf), until a reopen.
        const issues = p.db.all<{ external_id: string }>("SELECT DISTINCT external_id FROM issue_links WHERE test_case_id = ? ORDER BY external_id", test.id).map((r) => r.external_id);
        if (issues.length) await store.note(job.projectId, f.id, { by: "engine", reason: `Its issue ${issues.join(", ")} no longer marks ${test.testKey} as expected to fail: resolved by the fix in ${claim.headSha ? claim.headSha.slice(0, 7) : "the application as it is now"}. A reopen makes it count again.` });
        await promoteToRegression(p, job.projectId, test.id);
        const related = await relatedTests(p, job.projectId, f.id, test.id);
        await store.note(job.projectId, f.id, { by: "engine", reason: `Its test ${test.testKey} is in the “${REGRESSION_SUITE}” suite now. ${related.note}` });
        out.push({ id: f.id, fixed: true, reason, related: related.testIds });
    }, VERIFY_BUDGET, signal);
    for (const { item, why } of run.timedOut) await note(item.f, `Fix claimed — not checked: ${why}`);
    for (const { f } of run.left) await note(f, `Fix claimed — not checked: ${run.stopped ?? "the verification budget was used."}`);
    return out;
}

/**
 * Why the test as it is now cannot check the fix, or undefined: the check the finding's attempts failed (the step they failed at most) is
 * no longer that check with that expected value, so a pass would not show the bug gone (a repair or an edit that made the test expect what
 * the bug shows). A stored value is redacted and cut as the attempts store it; one with a hidden part is taken as the same.
 */
export function checkChanged(f: Pick<CandidateFindingRecord, "attempts">, spec: VerifyTest["spec"]): string | undefined {
    const bug = bugCheckOf(f);
    if (!bug) return undefined;
    const { at, a } = bug;
    const step = spec.steps[at - 1] as Record<string, unknown> | undefined;
    const now = step?.expected === undefined ? undefined : redactText(String(step.expected), VIEW_LIMITS.refMax);
    const sameValue = a.value === undefined || a.value === now || a.value.includes(HIDDEN);
    if (step && (a.check ?? "") === String(step.check ?? "") && sameValue) return undefined;
    return `Fix claimed — not checked: the test no longer has the check the bug failed (step ${at}${a.value !== undefined ? `, “${a.value}”` : ""}), so a pass would not show the bug is gone.`;
}

/** The check the finding's attempts failed (the step they failed at most) and one attempt that failed there; undefined without one. */
function bugCheckOf(f: Pick<CandidateFindingRecord, "attempts">): { at: number; a: Partial<Attempt> } | undefined {
    const failed = (f.attempts as Array<Partial<Attempt>>).filter((a) => a.outcome === "failed" && a.failedStep !== undefined && !a.stepFault && (a.check !== undefined || a.value !== undefined));
    const counts = new Map<number, number>();
    for (const a of failed) counts.set(a.failedStep!, (counts.get(a.failedStep!) ?? 0) + 1);
    const at = [...counts].sort((x, y) => y[1] - x[1])[0]?.[0];
    const a = failed.find((x) => x.failedStep === at);
    return a && at !== undefined ? { at, a } : undefined;
}

/** The finding's test joins the project's Regression suite (made on first use); a test already there is not added twice. */
export async function promoteToRegression(p: Platform, projectId: string, testId: string): Promise<string> {
    const suites = new SuiteStore(p.sql);
    const suite =
        (await suites.findByName(projectId, REGRESSION_SUITE)) ??
        (await suites.create({ projectId, name: REGRESSION_SUITE, description: "Tests of bugs that were fixed: each fails again if its bug comes back." }));
    await suites.addTests(suite.id, [testId]);
    return suite.id;
}

/** The tests that cover the finding's pages and endpoints (the selection preview), the finding's own test left out. A recommendation only. */
export async function relatedTests(p: Platform, projectId: string, findingId: string, ownTestId: string): Promise<{ testIds: string[]; note: string }> {
    const area = (await pastFindings(p.sql, p.repo, projectId)).find((x) => x.id === findingId);
    if (!area) return { testIds: [], note: "The finding names no page or endpoint, so no other test is recommended." };
    const c = await projectCoverage(p.repo, p.store, projectId);
    const { changes, ignored, notProcessed } = readChanges({ pages: area.pages, endpoints: area.endpoints }, c.app);
    const preview = previewSelection(c.tests, changes, ignored, { ...(c.apiPrefix ? { apiPrefix: c.apiPrefix } : {}), notProcessed });
    // The tests the area reaches; ones whose coverage is not known are not "the same area" (a full run is the place for them).
    const picked = preview.matched.filter((t) => t.testId !== ownTestId);
    if (!picked.length) return { testIds: [], note: "No other test covers the same area." };
    const keys = picked.slice(0, 10).map((t) => t.testKey);
    return { testIds: picked.map((t) => t.testId), note: `Tests of the same area to run next: ${keys.join(", ")}${picked.length > keys.length ? ` and ${picked.length - keys.length} more` : ""}. ${RECOMMENDATION_NOTE}` };
}

/**
 * After a run (schedule-services.ts onJobFinished): a Fixed finding whose test failed in this run, or that this run found again, came
 * back. It moves to Verification pending, so verification checks it again. Returns the findings reopened.
 */
export async function reopenReturned(p: Platform, job: JobRow): Promise<CandidateFindingRecord[]> {
    const store = new CandidateFindingStore(p.sql);
    const fixed = await store.inStates(job.projectId, ["fixed"]);
    if (!fixed.length) return [];
    const rows = p.repo.db.all<{ test_case_id: string; status: string }>("SELECT test_case_id, status FROM test_executions WHERE job_id = ? ORDER BY attempt, started_at", job.id);
    const last = new Map(rows.map((r) => [r.test_case_id, r.status]));
    const out: CandidateFindingRecord[] = [];
    for (const f of fixed) {
        const status = f.testId ? last.get(f.testId) : undefined;
        const failed = status === "failed" || status === "timedOut";
        if (!failed && f.lastJobId !== job.id) continue;
        const key = f.testId ? p.repo.getTest(f.testId)?.testKey : undefined;
        const why = failed ? `${key ?? "its test"} failed again in run ${job.id.slice(0, 8)}` : `run ${job.id.slice(0, 8)} found it again`;
        const moved = await store.transition(job.projectId, f.id, { to: "verification_pending", by: "engine", reason: `Reopened: the bug came back (${why}).` }).catch(() => undefined);
        if (moved) out.push(moved);
    }
    return out;
}

/**
 * A successful deployment of a pull request's head commit (code-host/webhook.ts): the findings its "Fixes #n" (in its title or commit
 * messages; the description is not read, code-host/github.ts) link to are checked on it.
 * shortcut: the attempts go to the project's own address, where the deployment is taken to have landed, and only a pull request's head
 * commit is matched (a merge commit is not traced to its pull request); upgrade with per-deployment environments and GitHub's
 * commit-to-pull-request lookup.
 */
export async function checkFixesOfDeployment(p: Platform, codeHost: CodeHostStore, projectId: string, headSha: string): Promise<{ jobId?: string; skipped?: string; refused?: Array<{ id: string; why: string }> }> {
    const ev = p.db.get<{ pr: number | string }>("SELECT pr FROM pr_events WHERE project_id = ? AND head_sha = ? AND pr IS NOT NULL ORDER BY received_at DESC LIMIT 1", projectId, headSha);
    if (!ev) return { skipped: "No pull request of this repository has this commit as its head." };
    const pr = Number(ev.pr);
    const client = codeHost.client(projectId);
    const repo = codeHost.get(projectId);
    if (!client || !repo) return { skipped: "No repository is connected to this project." };
    const [info, commits] = await Promise.all([client.pr(pr), client.commits(pr)]);
    const linked = await findingsFixedBy(p, projectId, [info.title, ...commits.map((c) => c.message)].join("\n"), repo);
    if (!linked.length) return { skipped: `Pull request #${pr} names no issue filed from a confirmed finding (“Fixes #n”).` };
    // Nobody waits for this answer (the webhook was answered already): what cannot be checked says why in the finding's history.
    const store = new CandidateFindingStore(p.sql);
    const notChecked = (id: string, why: string) => store.note(projectId, id, { by: "engine", reason: `Fix claimed by pull request #${pr} — not checked: ${why}` });
    let claimed: Awaited<ReturnType<typeof claimFix>>;
    try {
        claimed = await claimFix(p, projectId, { findingIds: linked.map((f) => f.id), by: "issue", source: `pull request #${pr}`, headSha });
    } catch (e) {
        for (const f of linked) await notChecked(f.id, redactText(e instanceof Error ? e.message : String(e), 400));
        throw e;
    }
    for (const r of claimed.refused) await notChecked(r.id, r.why);
    return claimed;
}

/**
 * A fix check's job ended (schedule-services.ts onJobFinished, also for a job stopped or given up while queued): each finding it never
 * got to says so in its history. checkFix notes every finding it reaches, so only a job that ended before or during it leaves one out.
 */
export async function noteUncheckedFixes(p: Platform, job: JobRow): Promise<void> {
    const claim = job.options.fixCheck;
    if (!claim) return;
    const store = new CandidateFindingStore(p.sql);
    const run = job.id.slice(0, 8);
    const why = job.error ? redactText(job.error.split("\n")[0]!, 300) : `It ended ${job.status.toLowerCase().replace(/_/g, " ")}.`;
    for (const id of claim.findingIds) {
        const h = await store.history(job.projectId, id);
        const at = h.findLastIndex((e) => e.reason?.includes(`(verification run ${run})`));
        if (at < 0 || h.slice(at + 1).some((e) => /^(Fix claimed —|Fixed: )/.test(e.reason ?? ""))) continue;
        await store.note(job.projectId, id, { by: "engine", reason: `Fix claimed — not checked: verification run ${run} ended before it got to this finding. ${why}` });
    }
}
