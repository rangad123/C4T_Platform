/**
 * Candidate findings (testing-engine Phase 3, candidate-finding-store.ts): what exploration found, as candidates for a person to
 * review. Reading needs access to the project (auth/roles.ts); nothing here changes a finding, and none is ever "confirmed" in Phase 3.
 *
 *   GET /api/projects/:id/candidate-findings?job=&agent= → { findings: [CandidateFindingRecord & { review }] }, newest seen first; `job`:
 *                                                     that run's (found first or last), `agent`: that agent's runs'. Another project's run answers 404. `review`
 *                                                     is what the results card shows (Phase 5 U1): the status label (findings/score.ts
 *                                                     `label`: never "Confirmed" below high confidence), severity and confidence each
 *                                                     with its basis, reproduction "same of of", the saved test's steps and the
 *                                                     the headline (what differed), the expected result the failing check names, the
 *                                                     account it signs in as, the requests the failing attempt sent (with bodies), the
 *                                                     verification attempts' screenshots, the finding's own run and the files it kept
 *                                                     (`evidence`: jobId, kept [{ id, kind }], missing in words), the
 *                                                     likely cause with its label (root-cause.ts; null, with `noCause` saying why,
 *                                                     while none was found), the state's name and rank, and whether a person may Confirm or
 *                                                     call it Not a bug (lifecycle.ts), the issue it was filed as (or null), and how
 *                                                     its latest fix check went (`fixCheck`, its history line, or null).
 *                                                     Computed here, so the page has no rule of its own.
 *   GET /api/projects/:id/objectives                  → { available: true, objectives: [{ id, kind, source, question, expected, operators,
 *                                                     priority, reason }], overCap } from the latest analysed model, worked out the way
 *                                                     the objective stage does (explore/objectives.ts) with the project's level, without
 *                                                     AI; { available: false, objectives: [], message } when there is no analysed model.
 *   GET /api/projects/:id/jobs/:jobId/coverage        → { available: true, stopReason, stopDetail, budgets, usage, coverage, actionLog,
 *                                                     actionLogOmitted } of a run that explored by objectives (exploration-store.ts);
 *                                                     only these fields, never the outcomes' or objectives' text. { available: false,
 *                                                     message } for a run without one. Another project's run answers 404.
 *                                                     Either answer carries `layers` (C12, the layer report) when the run has one.
 */
import { levelSettings } from "../../engine/levels.js";
import { objectivesFrom } from "../../engine/explore/objectives.js";
import { isReproduced, reproduction } from "../../engine/findings/classify.js";
import { FINDING_STATES, moversOf, STATE_LABEL } from "../../engine/findings/lifecycle.js";
import { ROOT_CAUSE_LABEL_TEXT } from "../../engine/findings/root-cause.js";
import { confidenceScore, label, severityOf } from "../../engine/findings/score.js";
import { SEVERITIES, type Severity } from "../../engine/validation/severity.js";
import { CANDIDATE_FINDINGS_LIST_MAX, CandidateFindingStore, type CandidateFindingRecord } from "./candidate-finding-store.js";
import { fromCandidate } from "./adapters.js";
import { notReplayed } from "./verify-service.js";
import { projectRootCause } from "../code-host/source.js";
import { loadExploration, loadLayerReport } from "../explore/store.js";
import { jobBelongsTo } from "../testing-agents/workspace.js";
import { HttpError } from "../http/http-error.js";
import type { AgentId } from "../testing-agents/agents.js";
import { fixedSinceFiled, IntegrationStore } from "../issues/store.js";
import { SecretBox } from "../secrets/secrets.js";
import { appKnowledgeOf } from "../runs/job-runner.js";
import { findingRunFiles, verificationFiles } from "./report-facts.js";
import type { RouteCtx } from "../routes/types.js";
import type { JobRow } from "../repo.js";

const NO_MODEL = "This project has no analysed model of the application yet, so there are no objectives to show; explore the application first.";
const NO_COVERAGE = "This run has no coverage record: it did not explore by objectives, or it ran before coverage was recorded.";

export function registerExploreFindingRoutes(ctx: RouteCtx): void {
    const { app, p, repo } = ctx;
    const store = new CandidateFindingStore(p.sql);
    const issues = new IntegrationStore(p.db, new SecretBox(p.config.dataDir, p.config.SECRET_KEY));

    const reviewOf = async (r: CandidateFindingRecord, fixChecks: () => JobRow[]) => {
        const t = r.testId ? repo.getTest(r.testId) : undefined;
        const view = fromCandidate(r, t && t.projectId === r.projectId && !t.unreadable ? { id: t.id, title: t.title, spec: t.spec, meta: t.generationMeta, reason: t.validationReason } : undefined);
        const scored = severityOf(view);
        const stored = SEVERITIES.includes(r.severity as Severity) ? (r.severity as Severity) : undefined;
        const severity = stored ?? scored.severity;
        // A fixed rule's result (an axe rule, a header or exposed-file check, a timing) is a fact: high confidence, no replay, and a person
        // may confirm it at once, as the report calls it. AI-judged findings keep their score.
        const fact = notReplayed(r, t && t.projectId === r.projectId && !t.unreadable ? { spec: t.spec, meta: t.generationMeta } : undefined) !== undefined;
        const conf = fact ? { confidence: "high" as const, basis: "a fixed rule's result: a fact, so it needs no replay" } : (r.confidenceDetail ?? confidenceScore(view));
        const rep = reproduction(view.attempts);
        // The cause verification kept (with the project's repository and the job's model); a finding verified before that gets the
        // repository's deterministic answer (code-host/source.ts). No AI call here.
        const rc = r.rootCause ?? (await projectRootCause(p, r.projectId, [view]));
        const history = await store.history(r.projectId, r.id);
        const fixCheck = history.filter((e) => e.reason && /^(Fix claimed|Fixed: )/.test(e.reason)).at(-1)?.reason ?? null;
        const at = rc.location ? `${rc.location.file}:${rc.location.line}${rc.location.function ? ` in ${rc.location.function}()` : ""}. ` : "";
        return {
            label: label({ state: r.state, severity, confidence: conf.confidence, security: false, reproduced: isReproduced(rep) }),
            severity,
            // A stored severity keeps the basis only when the rules still agree with it.
            severityBasis: stored && stored !== scored.severity ? null : scored.basis,
            confidence: conf.confidence,
            confidenceBasis: conf.basis,
            reproduction: rep,
            steps: view.steps,
            // The report's own lines (V10): the difference, the expected result the failing check names, who signed in, what was sent.
            headline: view.observed,
            expected: { text: view.expected.text, source: view.expected.source },
            account: view.account ?? null,
            // A recorded attempt's requests; with none, the detection's own lines are the evidence's, shown as recorded (adapters.ts).
            requests: ((r.attempts.length ? view.attempts : []).find((a) => a.outcome === "failed" && a.requests.length)?.requests ?? []).map((q) => `${q.method} ${q.path}${q.body ? ` ${q.body}` : ""} → ${q.error ?? q.status ?? "no answer"}`),
            // The newest verification's attempt screenshots, kept with the finding's test (verify-service.ts verifyDepsOf keep).
            screenshots: verificationFiles(repo.db, r, "screenshot").map((x) => x.id),
            // The run this finding's evidence is from (its last run, else its first) and what that run kept of the test, by id and
            // kind; `missing` says in words what it did not keep (RQ-B: never another run's files, never a claim without a file).
            evidence: await (async () => {
                const own = await findingRunFiles(p.sql, r);
                const kinds = new Set((own.kept ?? []).map((k) => k.kind));
                const missing = own.kept === undefined ? [] : [["screenshot", "No screenshot was kept for this run."], ["trace", "No trace was kept for this run."], ["evidence", "No network and console record was kept for this run."]].flatMap(([k, why]) => (kinds.has(k!) ? [] : [why!]));
                return { jobId: own.run?.jobId ?? null, kept: own.kept ?? [], missing };
            })(),
            // A cause only when one was found at a code location; otherwise the reason there is none (said once on the card).
            cause: rc.location ? { label: ROOT_CAUSE_LABEL_TEXT[rc.label], text: `${at}${rc.location.explanation ?? rc.reason}` } : null,
            noCause: rc.location ? null : rc.reason,
            // The state's name and its place in the lifecycle (the folded groups' order), and the verdicts a person may give from it.
            stateLabel: STATE_LABEL[r.state],
            stateRank: FINDING_STATES.indexOf(r.state),
            personMay: { confirm: moversOf(r.state, "confirmed", fact).includes("person"), notABug: moversOf(r.state, "not_a_bug").includes("person") },
            ...(fact ? { fact: true as const } : {}),
            // The issue it (or its group) was filed as (issues/store.ts linksForFinding), so a reload still says so; none when the bug
            // was fixed since and came back, so File issue files it again (reports-8).
            issue: (() => {
                const link = issues.linksForFinding(r.id)[0];
                return link && !fixedSinceFiled(link, history) ? link : null;
            })(),
            // How the latest fix check went, in its history's words (findings/regression-service.ts): asked, still reproduces, or Fixed.
            fixCheck,
            // The run of that check (its page says what it did and how it went), newest first.
            fixCheckJobId: fixCheck ? (fixChecks().find((j) => j.options.fixCheck?.findingIds.includes(r.id))?.id ?? null) : null,
        };
    };

    app.get("/api/projects/:id/candidate-findings", async (req) => {
        const { id } = req.params as { id: string };
        ctx.project(id);
        const q = req.query as { job?: unknown; agent?: unknown };
        const job = typeof q.job === "string" && q.job !== "" ? q.job : undefined;
        if (job !== undefined && repo.getJob(job)?.projectId !== id) throw new HttpError(404, "Run not found");
        const byAgent = typeof q.agent === "string" && q.agent !== "" ? (q.agent as AgentId) : undefined;
        // An agent's findings are picked out of all the project's, then capped: the newest 500 of the project may belong to other agents.
        let list = byAgent ? await store.inStates(id, FINDING_STATES) : await store.list(id, job ? { jobId: job } : {});
        // One agent's findings (its agent page): found first or last by one of that agent's runs (agent-workspace.ts jobBelongsTo).
        if (byAgent) {
            const mine = new Set(repo.listJobs(id).filter((j) => jobBelongsTo(j, byAgent)).map((j) => j.id));
            list = list.filter((r) => (!job || r.firstJobId === job || r.lastJobId === job) && ((r.firstJobId !== null && mine.has(r.firstJobId)) || (r.lastJobId !== null && mine.has(r.lastJobId)))).slice(0, CANDIDATE_FINDINGS_LIST_MAX);
        }
        // The project's fix-check runs, read once for the whole list and only when a finding had a fix check.
        let fixChecks: JobRow[] | undefined;
        const fixChecksOnce = () => (fixChecks ??= repo.listJobs(id, { fixChecks: true }));
        return { findings: await Promise.all(list.map(async (r) => ({ ...r, review: await reviewOf(r, fixChecksOnce) }))) };
    });

    app.get("/api/projects/:id/objectives", async (req) => {
        const { id } = req.params as { id: string };
        ctx.project(id);
        const { appKnowledge: k } = await appKnowledgeOf(repo, id);
        if (!k?.objectiveInputs) return { available: false, objectives: [], message: NO_MODEL };
        // The numbers the objective stage uses (orchestrator.ts objectivePursuits): the level of the project's latest application.
        const lv = levelSettings(repo.getLatestApplicationPublic(id)?.config as { level?: unknown } | undefined);
        const b = lv.exploration;
        const { objectives, overCap } = objectivesFrom(k.objectiveInputs, k.rules, k.workflows, { maxObjectives: b.objectives, budget: { steps: lv.authoringMaxSteps, minutes: b.perObjective.minutes, tokens: b.perObjective.tokens } });
        return {
            available: true,
            objectives: objectives.map((o) => ({ id: o.id, kind: o.kind, source: o.source.ref, question: o.question, expected: o.expected, operators: o.operators, priority: o.priority, reason: o.reason })),
            overCap,
        };
    });

    app.get("/api/projects/:id/jobs/:jobId/coverage", async (req) => {
        const { id, jobId } = req.params as { id: string; jobId: string };
        ctx.project(id);
        if (repo.getJob(jobId)?.projectId !== id) throw new HttpError(404, "Run not found");
        const e = await loadExploration(repo, p.store, jobId);
        // C12: which layers the run checked (any exploration since Phase 4), with or without a coverage record.
        const layers = await loadLayerReport(repo, p.store, jobId);
        if (!e) return { available: false, message: NO_COVERAGE, ...(layers ? { layers } : {}) };
        return { ...(layers ? { layers } : {}), available: true, stopReason: e.stopReason, stopDetail: e.stopDetail, budgets: e.budgets, usage: e.usage, coverage: e.coverage, actionLog: e.actionLog, actionLogOmitted: e.actionLogOmitted };
    });
}
