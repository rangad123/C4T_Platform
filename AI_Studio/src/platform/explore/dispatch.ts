/**
 * The dispatch worker's side of an exploration on a runner (see explore-task.ts for how it works): send the explore task to the
 * job's starter's runner and wait for its summary, as RemoteExecutor waits for a run (agent-services.ts).
 */
import { randomUUID } from "node:crypto";
import { EXPLORE_AWAY_MS, type ResultRequest, type TaskOffer } from "../../agent-protocol/schema.js";
import { parseExploration } from "../../agent-protocol/exploration.js";
import type { EngineEvent } from "../../engine/context.js";
import type { GenerationSummary } from "../../engine/orchestrator.js";
import { LayerReportSchema } from "../../engine/validation/layers.js";
import { RunnerAgentError, type AgentService } from "../runners/agent-services.js";
import { refusalsOf } from "../runners/agent-store.js";
import { parkForHandover } from "../runners/runner-handover.js";
import { forgetExploreLlm } from "./llm.js";
import { dropExplorePresets, exploreRepoSink, forgetExploreSink, presetExploreHandle } from "./sink.js";
import { EXPLORE_ADAPTER_ID, EXPLORE_NO_SUMMARY, EXPLORE_RUNNER_GONE, exploreModeOfRequest, exploreOffer, objectivesProblem, requestSecrets, requirementsForRunner, withoutObjectives, type ExploreMode, type ExploreRequest } from "./task.js";
import type { JobLlmDeps } from "../runs/job-runner.js";
import type { JobRow } from "../repo.js";

/** What builds each exploration's model: the job's own runner deps (the worker's), so the AI is made exactly as for a job on the server. */
const llmDeps = new Map<string, JobLlmDeps>();
/** The deps the explore llm route builds this task's model with (explore-llm.ts), or undefined when this process does not look after it. */
export const exploreLlmDeps = (taskId: string): JobLlmDeps | undefined => llmDeps.get(taskId);

/** How the job's events name the work, by mode. */
const WORDS: Record<ExploreMode, { noun: string; doing: string; verb: string }> = {
    generate: { noun: "exploration", doing: "Exploring", verb: "explore the application" },
    plain: { noun: "described test", doing: "Building the test", verb: "build the test from your description" },
    agent: { noun: "agent run", doing: "Running the agent", verb: "do the agent run" },
    mobile: { noun: "phone exploration", doing: "Exploring the phone app", verb: "explore the phone app" },
    assessment: { noun: "security assessment", doing: "Running the security assessment", verb: "run the security assessment" },
};

const sleep = (ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve) => {
        const t = setTimeout(done, ms);
        function done() {
            clearTimeout(t);
            signal.removeEventListener("abort", done);
            resolve();
        }
        signal.addEventListener("abort", done, { once: true });
    });

/**
 * Hand the exploration to the job's starter's runner and wait for its summary. Throws "Job cancelled" when the job's signal ends it (a person's
 * stop, the time limit, a lost lease: the task is stopped in every case, never resumed), a RunnerAgentError when the runner could not do it.
 */
export async function exploreOnRunner(
    svc: AgentService,
    o: { deps: JobLlmDeps; job: JobRow; mode?: ExploreMode; request: ExploreRequest; secrets?: string[]; modelName: string; frameworkSettings?: unknown; signal: AbortSignal; emit: (e: EngineEvent) => void },
): Promise<GenerationSummary> {
    const { job, signal } = o;
    if (signal.aborted) throw new Error("Job cancelled");
    if (svc.draining) return parkForHandover(job.id);
    // An exploration of a phone app is the "mobile" mode (on the phone attached to the runner; an older runner is never offered it).
    const mode = exploreModeOfRequest(o.mode, o.request as { targets?: unknown });
    // After a platform restart the job is taken up again: the task already on the runner carries on (or its result is read), never a second one.
    // Not one being stopped: after a crash the re-queue stops it (runner-only.ts), and marks a finished one whose saved tests it removed.
    const earlier = svc.store.tasksOfJob(job.id).find((t) => t.adapterId === EXPLORE_ADAPTER_ID && (t.status === "queued" || ((t.status === "running" || t.status === "done") && !t.cancelRequested)));
    let taskId: string = randomUUID();
    if (earlier) {
        taskId = earlier.id;
        llmDeps.set(taskId, o.deps);
        o.emit({ stage: "orchestration", kind: "explore_resumed", message: `Picked up again: the ${WORDS[mode].noun} carries on on your runner.` });
    } else {
        // A test the work changes but did not create (a described test being rebuilt) goes to the runner as a handle of this task, never its id.
        const replace = (o.request as { replace?: { handle: { id: string; testId: string } } }).replace;
        let request = (replace ? { ...o.request, replace: { ...replace, handle: presetExploreHandle(taskId, replace.handle) } } : o.request) as ExploreRequest;
        // Continuing a stopped creation: the tests it carries on are named the same way, by handles of this task.
        const carry = (request as { carry?: Array<{ handle: { id: string; testId: string } }> }).carry;
        if (carry?.length) request = { ...request, carry: carry.map((c) => ({ ...c, handle: presetExploreHandle(taskId, c.handle) })) } as unknown as ExploreRequest;
        // The app file uploaded to the platform is a path on the platform's disk: the runner's phone uses the app installed on it.
        const mobile = (request as { mobile?: { apkPath?: string } }).mobile;
        if (mode === "mobile" && mobile?.apkPath) request = { ...request, mobile: { ...mobile, apkPath: undefined } } as unknown as ExploreRequest;
        // A plugged-in phone only when the runner's owner allowed it (Settings, Your runner), as for a phone session; else an emulator.
        if (mode === "mobile") request = { ...request, runnerPhone: { realPhone: svc.ownRunner(svc.jobStarter(job.id).ownerId, job.projectId)?.token.allowRealPhone === true } } as unknown as ExploreRequest;
        const secrets = requestSecrets(request as Parameters<typeof requestSecrets>[0], [...(o.secrets ?? []), ...svc.projectSecrets(job.projectId)]);
        // Phase 3 (P3-21): exploring by objectives only on a runner that says it can; an older one explores as before, and the job says why.
        const runner = svc.ownRunner(svc.jobStarter(job.id).ownerId, job.projectId)?.agent;
        const tooOld = mode === "generate" && (request as { objectives?: unknown }).objectives === true && runner ? objectivesProblem(runner) : undefined;
        if (tooOld) {
            request = withoutObjectives(request);
            o.emit({ stage: "orchestration", kind: "objectives_need_runner", level: "warn", message: tooOld });
        }
        request = requirementsForRunner(request, runner);
        // A visible browser window only when the starter's own runner has "Show the browser while exploring" on (Settings, Your runner).
        const showBrowser = svc.ownRunner(svc.jobStarter(job.id).ownerId, job.projectId)?.token.showBrowser === true;
        let offer: TaskOffer;
        try {
            offer = exploreOffer({ taskId, job, mode, request, modelName: o.modelName, frameworkSettings: o.frameworkSettings, secrets, leaseSeconds: svc.limits.leaseSeconds, showBrowser });
        } catch (e) {
            throw new RunnerAgentError(`This ${WORDS[mode].noun} cannot be sent to your runner: ${e instanceof Error ? e.message.split("\n")[0] : "invalid request"}`);
        }
        llmDeps.set(taskId, o.deps);
        svc.store.enqueue({ id: taskId, projectId: job.projectId, jobId: job.id, adapterId: EXPLORE_ADAPTER_ID, payloadEnc: svc.encrypt(offer), files: [] });
        o.emit({ stage: "orchestration", kind: "explore_queued", message: `Sent the ${WORDS[mode].noun} to your runner.` });
    }
    let stopped = false;
    try {
        return await waitForExplore(svc, taskId, job, mode, o.emit, signal);
    } catch (e) {
        // A person's stop may reach the runner (its calls refused) before the job's signal: either way it is a stop.
        stopped = signal.aborted || o.deps.repo.isCancelRequested(job.id);
        throw e;
    } finally {
        if (signal.aborted || svc.draining) svc.store.requestCancel(taskId);
        // A stopped exploration is not a verdict on a test: the ones that had no result yet go back to what they were (as runJobAs does on a cancel).
        if (stopped) await exploreRepoSink(taskId)?.restoreInterrupted().catch(() => 0);
        // What the runner saved is stored before the job's final status (runJobAs's finish), and the task's AI state goes with the task.
        await forgetExploreSink(taskId, o.deps).catch(() => undefined);
        await Promise.resolve(forgetExploreLlm(taskId, o.deps)).catch(() => undefined);
        llmDeps.delete(taskId);
        dropExplorePresets(taskId);
    }
}

/**
 * Wait for an explore task's summary (also an assessment's, on-runner.ts: its task has no job, so it names its owner, and a platform restart
 * does not park it: the assessment loop's own lease and stop look after it).
 */
export async function waitForExplore(svc: AgentService, taskId: string, job: Pick<JobRow, "id" | "projectId">, mode: ExploreMode, emit: (e: EngineEvent) => void, signal: AbortSignal, owner?: { ownerId: string | null }): Promise<GenerationSummary> {
    const starter = owner ?? svc.jobStarter(job.id);
    let announced = false;
    let silent = false;
    let noAgentSince: number | undefined;
    for (;;) {
        if (signal.aborted) throw new Error("Job cancelled");
        if (svc.draining && !owner) return parkForHandover(job.id);
        svc.sweep();
        const t = svc.store.getTask(taskId);
        if (!t) throw new RunnerAgentError("The exploration was removed before it finished.");
        if (t.status === "queued") {
            // The same rules as offering: the starter's own runner, online, and one that can explore.
            const own = svc.ownRunner(starter.ownerId, job.projectId);
            const a = own?.online ? own.agent : undefined;
            const refused = new Set(refusalsOf(t).map((r) => r.agentId));
            const problem = a ? svc.exploreTaskProblem(a, job.id, mode) : undefined;
            if (a && !refused.has(a.id) && !problem) noAgentSince = undefined;
            else if (refusalsOf(t).length > 0) {
                const reasons = [...new Map(refusalsOf(t).map((r) => [r.agentId, r.message])).values()].join(" ");
                svc.store.failQueuedOrRunning(taskId, `Your runner did not take the ${WORDS[mode].noun}. ${reasons}`.slice(0, 1000), "rejected");
            } else if (a && problem) svc.store.failQueuedOrRunning(taskId, problem, "rejected");
            else {
                noAgentSince ??= svc.clock();
                if (svc.clock() - noAgentSince >= svc.limits.noAgentGraceMs) svc.store.failQueuedOrRunning(taskId, svc.noRunnerSentence(job.id));
            }
        } else if (t.status === "running") {
            const name = () => {
                const a = t.agentId ? svc.store.getAgent(t.agentId) : undefined;
                return (a ? svc.runnerName(a) : undefined) ?? "your computer";
            };
            if (!announced) {
                announced = true;
                emit({ stage: "orchestration", kind: "explore_on_runner", message: `${WORDS[mode].doing} on your runner “${name()}”.` });
            }
            // Past its lease the task still waits for this runner (agent-store.ts sweep); the person is told, and told again when it is back.
            const pastLease = t.phase !== "assigned" && t.leaseUntil !== null && t.leaseUntil < svc.clock();
            if (pastLease !== silent) {
                silent = pastLease;
                if (silent) emit({ stage: "orchestration", kind: "explore_runner_silent", level: "warn", message: `Your runner “${name()}” is not answering. The ${WORDS[mode].noun} waits up to ${EXPLORE_AWAY_MS / 60_000} minutes for it and then ends. Check that the computer is on and online, or stop the ${WORDS[mode].noun} now.` });
                else emit({ stage: "orchestration", kind: "explore_runner_back", message: `Your runner “${name()}” answers again; the ${WORDS[mode].noun} carries on.` });
            }
        } else if (t.status === "done") {
            const result = svc.decrypt<ResultRequest>(t.resultEnc!);
            const s = result.explore;
            if (!s) throw new RunnerAgentError(EXPLORE_NO_SUMMARY);
            // Row 184: the coverage record of an exploration by objectives, kept only when it is well formed and within its size cap.
            const record = s.exploration === undefined ? undefined : parseExploration(s.exploration);
            if (record && !record.ok) emit({ stage: "orchestration", kind: "exploration_record_dropped", level: "warn", message: `Your runner's coverage record for this ${WORDS[mode].noun} could not be kept (${record.problem}), so the run has no coverage record.` });
            const exploration: GenerationSummary["exploration"] = record?.ok ? record.value : undefined;
            const layers = LayerReportSchema.safeParse(s.layers);
            return { model: (s.model ?? null) as GenerationSummary["model"], testsGenerated: s.testsGenerated, testsValidated: s.testsValidated, testsFailedValidation: s.testsFailedValidation, testsNeedingReview: s.testsNeedingReview, ...(s.testsCarried ? { testsCarried: s.testsCarried } : {}), errors: s.errors, ...(s.plan ? { plan: s.plan as GenerationSummary["plan"] } : {}), ...(exploration ? { exploration } : {}), ...(layers.success ? { layers: layers.data } : {}) };
        } else if (t.status === "cancelled") {
            throw new Error("Job cancelled");
        } else {
            if (t.phase === "lost_connection") throw new RunnerAgentError(EXPLORE_RUNNER_GONE);
            const unclaimed = t.phase === "timed_out" && !t.agentId;
            throw new RunnerAgentError(unclaimed ? svc.noRunnerSentence(job.id) : (t.error ?? `Your runner could not ${WORDS[mode].verb}.`));
        }
        await sleep(svc.limits.watchMs, signal);
    }
}
