import { randomUUID } from "node:crypto";
import type { Config } from "../../config.js";
import { ENGINE_CHECKS } from "../../engine/preflight/run.js";
import type { CheckAdapter, CheckOutcome } from "../../engine/preflight/types.js";
import { agentServiceOf } from "../runners/agent-services.js";
import { jobOwnerId } from "../runners/agent-store.js";
import type { LlmClient } from "../../engine/llm/provider.js";
import { secretBoxOf, serverHasKey, type WorkAi } from "../ai/config.js";
import { IdentityStore } from "../environments/identity-store.js";
import { assertAllowedTarget } from "../http/net-guard.js";
import type { JobRow, Repo } from "../repo.js";
import { capturedApisFor, missingInputs } from "../testing-agents/inputs-routes.js";
import { RUNNER_NOT_SET_UP, RUNNER_OFFLINE, runnersOnly } from "../runners/runner-only.js";
import type { ArtifactStore } from "../storage/storage.js";
import { agentById, type AgentId } from "../testing-agents/agents.js";

/** What the server-site checks read: the job and the platform state around it. */
export interface ServerCheckContext {
    repo: Repo;
    config: Config;
    store: ArtifactStore;
    job: JobRow;
    ai: WorkAi;
    /** The job's model, when there is one yet (not in a dry run): whether it reads images. */
    llm?: Pick<LlmClient, "modelName" | "imageObject">;
}

const ON_SERVER: CheckOutcome = { status: "pass", detected: "Runs on the platform's computer" };

/** The job owner's runner, as the runner refusals see it (agent-services.ts ownRunner). */
const runnerOf = (ctx: ServerCheckContext) => agentServiceOf(ctx.job.projectId)?.ownRunner(jobOwnerId(ctx.job.options), ctx.job.projectId);

/** The platform's address guard first (the server never reaches a refused host), then the portable reachability check. */
const guarded =
    (id: "app.reachable" | "api.reachable"): CheckAdapter =>
    async (req, input, signal) => {
        const url = id === "app.reachable" ? input.url : (input.apiBaseUrl ?? input.openApiUrl);
        if (url) {
            try {
                await assertAllowedTarget(url);
            } catch (e) {
                return { status: "fail", reason: e instanceof Error ? e.message : String(e), remediation: "Use an address this platform is allowed to test.", owner: "user" };
            }
        }
        return ENGINE_CHECKS[id]!(req, input, signal);
    };

/**
 * The server-site check adapters (CONTRACT.md §4.2). They wrap the existing guards and keep their words: the runner refusals, `ai.blocked`,
 * missingInputs. Built per job because they read its state; CheckAdapter itself gets only plain data.
 */
export function serverChecks(ctx: ServerCheckContext): Record<string, CheckAdapter> {
    const { repo, config, store, job, ai } = ctx;
    return {
        ...ENGINE_CHECKS,
        "app.reachable": guarded("app.reachable"),
        "api.reachable": guarded("api.reachable"),
        "runner.online": async () => {
            if (!runnersOnly(config)) return ON_SERVER;
            const own = runnerOf(ctx);
            if (!own) return { status: "fail", reason: RUNNER_NOT_SET_UP, remediation: "Open Settings, Your runner.", owner: "user" };
            if (!own.online) return { status: "fail", reason: RUNNER_OFFLINE, remediation: "Start the runner on your computer, then run again.", owner: "user" };
            return { status: "pass", detected: own.agent ? `${own.agent.name}, runner ${own.agent.version}` : "Online" };
        },
        // What the runner last reported about its browser (agent-protocol/schema.ts Capabilities); the executor site checks it for real.
        "runner.capability": async () => {
            if (!runnersOnly(config)) return ON_SERVER;
            const caps = runnerOf(ctx)?.agent?.capabilities;
            if (!caps) return { status: "fail", reason: "Your runner has not reported what it can run yet.", remediation: "Start the runner on your computer and wait until Settings shows it online.", owner: "user" };
            if (caps.browser) return { status: "pass", detected: `${caps.browser.name}${caps.browser.version ? ` ${caps.browser.version}` : ""} (${caps.browser.source}), as last reported` };
            if (caps.browserNote) return { status: "fail", reason: caps.browserNote, remediation: "Wait for the runner to finish setting up its browser, or check its browser setting.", owner: "platform" };
            if (caps.browsers.includes("chromium")) return { status: "pass", detected: "Chromium, as last reported" };
            return { status: "fail", reason: "Your runner reported no browser it can use.", remediation: "Restart the runner so it can set up Chromium, or install Google Chrome or Microsoft Edge.", owner: "platform" };
        },
        "ai.provider": async () => {
            // Most refusals already say where to add a key (ai/config.ts NO_AI_KEY): the same advice twice reads as a stutter.
            if (ai.blocked) return { status: "fail", reason: ai.blocked, ...(ai.blocked.includes("Settings, AI keys") ? {} : { remediation: "Choose an AI key in Settings, AI keys, or ask an admin to assign one." }), owner: "user" };
            const c = ai.configuration;
            // The server's own key may be missing (open platform, no LLM key in .env): the run's client says so, or the settings do in a dry run.
            if (!c && (ctx.llm ? ctx.llm.modelName === "unavailable" : !serverHasKey(config))) {
                return { status: "fail", reason: "This server has no AI key of its own.", remediation: "Add your own key in Settings, AI keys, or add one to the server's .env file and restart it.", owner: "user" };
            }
            return { status: "pass", detected: c ? `${c.provider}, ${c.model}` : `${config.LLM_PROVIDER} (the server's key)` };
        },
        // The same test as the orchestrator's visionOn.
        "ai.vision": async () => {
            const llm = ctx.llm;
            if (!llm) return { status: "warn", reason: "Whether the model reads images is checked when the run starts." };
            if (typeof llm.imageObject === "function" && llm.modelName !== "unavailable") return { status: "pass", detected: llm.modelName };
            return { status: "fail", reason: "The AI model this run uses cannot look at screenshots.", remediation: "Choose a model that reads images in the agent's Settings, or turn off the visual checks.", owner: "user" };
        },
        // Keyed by requirement id: "credentials.accounts" (named test accounts) or "credentials.sign-in" (the application's own sign-in).
        "credentials.present": async (req) => {
            const missing: CheckOutcome = { status: "fail", owner: "user", remediation: "Add test accounts in the project's Settings, Test accounts." };
            if (req.id === "credentials.accounts") {
                try {
                    const n = new IdentityStore(repo.db, secretBoxOf(config)).get(job.projectId).length;
                    return n ? { status: "pass", detected: `${n} test account${n === 1 ? "" : "s"}` } : { ...missing, reason: "This project has no test accounts." };
                } catch (e) {
                    return { ...missing, reason: "The project's test accounts could not be read.", owner: "platform", remediation: "Tell the platform's administrator.", diagnostics: e instanceof Error ? e.message : String(e) };
                }
            }
            const c = repo.getApplication(job.applicationId)?.credentials;
            return (c?.username && c.password) || c?.apiToken || c?.apiAuthHeader ? { status: "pass" } : { ...missing, reason: "This application has no sign-in saved." };
        },
        // The same rule as the 409 at creation (testing-agents/inputs-routes.ts), so a run can never start past it.
        "input.present": async (_req, input) => {
            const agentId = input.agentId && agentById(input.agentId as AgentId) ? (input.agentId as AgentId) : undefined;
            if (!agentId) return { status: "pass", detected: "No agent inputs needed" };
            const app = repo.getApplication(job.applicationId);
            const missing = missingInputs([agentId], { openApiUrl: input.openApiUrl, capturedApis: capturedApisFor(repo, job.projectId, app?.url) }, input.targets);
            if (!missing.length) return { status: "pass" };
            return { status: "fail", reason: missing.map((m) => m.text).join(" "), remediation: "Add it on the project's Requirements tab, then run again.", owner: "user" };
        },
        // The job's starter may still run this project's tests (their access can change between the click and the start).
        permission: async () => {
            const ownerId = jobOwnerId(job.options);
            const svc = agentServiceOf(job.projectId);
            if (!runnersOnly(config) || !ownerId || !svc) return { status: "pass" };
            return svc.store.ownerMayRun(ownerId, job.projectId)
                ? { status: "pass" }
                : { status: "fail", reason: "The person who started this run may no longer run this project's tests.", remediation: "Ask a project admin for access, then run again.", owner: "user" };
        },
        // Screenshots and reports go to the artifact store: one small object written, read back and removed.
        "storage.writable": async () => {
            const key = `${job.projectId}/_artifacts/_preflight/${randomUUID()}`;
            try {
                await store.put(key, "ok");
                const back = (await store.getBytes(key)).toString();
                await store.delete(key).catch(() => undefined);
                if (back !== "ok") return { status: "fail", reason: "Files saved for this run could not be read back.", owner: "platform" };
                return { status: "pass", detected: store.kind === "s3" ? "Cloud storage" : "Local disk" };
            } catch (e) {
                return { status: "fail", reason: "Screenshots and reports cannot be saved right now.", remediation: "Tell the platform's administrator: the artifact storage refuses writes.", owner: "platform", diagnostics: e instanceof Error ? e.message : String(e) };
            }
        },
    };
}
