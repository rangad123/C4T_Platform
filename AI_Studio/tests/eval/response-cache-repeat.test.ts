/**
 * The project-wide AI response cache on repeats of an unchanged application (platform/ai/llm-response-cache.ts): three plan-only
 * explorations of one bench-shop project, nothing changed between them, every saving on. The cold run and the first repeat share no
 * question the cache may answer (the repeat's understanding prompt carries the reuse lines the cold one did not); the second repeat asks
 * the first repeat's questions again, so the cache answers at least one of them and the run reaches the model fewer times.
 * A scripted model; the platform, the bench app and the meter are real.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { ExtractionAnswerSchema } from "../../src/engine/intel/extract/rules.js";
import type { LlmClient } from "../../src/engine/llm/provider.js";
import { AnswerSchema as CasesAnswerSchema } from "../../src/engine/manual/generate.js";
import { BENCH_APPS, BenchAppHost } from "../../src/eval/bench/apps.js";
import { startPlatform } from "../../src/eval/bench/cli.js";
import { INPUTS_DIR } from "../../src/eval/bench/understanding/answer-key.js";
import { requirementsOf, seedApp } from "../../src/eval/bench/understanding/run.js";

const PORT = 9930;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-response-cache-"));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

/**
 * The model's answers: no rules, journeys or scenarios of its own; the requirements no scenario covers get one manual case each from the
 * requirements writer (planner.ts writeUnmappedRequirements), so every step finishes.
 */
const scripted: LlmClient = {
    modelName: "scripted",
    model: undefined as never,
    usage: { inputTokens: 0, outputTokens: 0 },
    text: async () => "",
    object: (async (args: { system: string; prompt: string; schema: unknown }) => {
        if (args.schema === CasesAnswerSchema) return { cases: [...args.prompt.matchAll(/^Reference: (.+)$/gm)].map((m) => ({ requirement: m[1]!, title: `Verify ${m[1]}`, priority: "high", type: "manual", steps: [{ action: "Follow the requirement", expected: "It holds" }] })) };
        if (args.schema === ExtractionAnswerSchema) return { rules: [], workflows: [], roles: [], transitions: [], entities: [] };
        if (/analysing a web application/.test(args.system)) return { siteType: "ecommerce", purpose: "A small shop", features: [], pagePurposes: [], journeys: [], authenticationMechanisms: [] };
        return { scenarios: [] };
    }) as LlmClient["object"],
};

it("answers a question of the second repeat of an unchanged application from the first repeat's answer, and asks the model less", async () => {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY", "LLM_PROVIDER", "LLM_MODEL", "LLM_BASE_URL", "LLM_MODEL_FAST"]) delete process.env[k];
    const env = { ...process.env, CONCURRENCY: "1", LLM_PROMPT_CACHE: "true", LLM_EXPLORATION_REUSE: "true", LLM_RESPONSE_CACHE: "true", LLM_SOURCE_REUSE: "true" };
    const p = await startPlatform(path.join(tmp, "data"), env, { makeLlm: () => scripted, pollMs: 200 });
    const app = BENCH_APPS.find((a) => a.id === "bench-shop")!;
    const host = new BenchAppHost(app, PORT);
    const account = app.understanding?.credentials ?? app.credentials!;
    try {
        await host.start("none");
        await seedApp(host.url, account, app.understanding?.seed);
        const project = (await p.client.call("POST", "/api/projects", { name: "Cache repeat" })).body;
        await p.client.call("PUT", `/api/projects/${project.id}/app-details`, { webUrl: host.url });
        await p.client.call("PUT", `/api/projects/${project.id}/agent-inputs`, { openApiUrl: `${host.url}/openapi.json` });
        await p.client.call("POST", `/api/projects/${project.id}/requirements/import`, { requirements: requirementsOf(fs.readFileSync(path.join(INPUTS_DIR, "bench-shop-requirements.md"), "utf8")) });
        const day = new Date().toISOString().slice(0, 10);
        const usage = async () => {
            const t = (await p.client.call("GET", `/api/usage?from=${day}&to=${day}&projectId=${encodeURIComponent(project.id)}`)).body?.totals ?? {};
            return { calls: Number(t.calls ?? 0), cachedCalls: Number(t.cachedCalls ?? 0) };
        };
        const runs: Array<{ calls: number; cachedCalls: number; hits: number }> = [];
        for (let run = 1; run <= 3; run++) {
            const before = await usage();
            const started = (await p.client.call("POST", `/api/projects/${project.id}/test-generation`, { url: host.url, targets: ["web", "api"], plan: true, credentials: { username: account.username, password: account.password } })).body;
            let job: { status: string; error?: string } = { status: "" };
            for (let i = 0; i < 1200 && !["COMPLETED", "PARTIALLY_COMPLETED", "FAILED"].includes(job.status); i++) {
                await new Promise((r) => setTimeout(r, 300));
                job = (await p.client.call("GET", `/api/test-generation/${started.jobId}`)).body;
            }
            expect(job.status, job.error).toBe("COMPLETED");
            // The analysis after the exploration is metered a moment after the job ends: read until the counts settle.
            let after = await usage();
            for (let i = 0; i < 20; i++) {
                await new Promise((r) => setTimeout(r, 300));
                const again = await usage();
                if (again.calls === after.calls && again.cachedCalls === after.cachedCalls) break;
                after = again;
            }
            const events = (await p.client.call("GET", `/api/test-generation/${started.jobId}/events?after=0`)).body as Array<{ kind: string }>;
            runs.push({ calls: after.calls - before.calls, cachedCalls: after.cachedCalls - before.cachedCalls, hits: events.filter((e) => e.kind === "response_cache_hit").length });
            // The bench app as it was: what a run added (a basket line, a sign-in) is not a change of the application.
            await host.reset();
            await seedApp(host.url, account, app.understanding?.seed);
        }
        const [cold, first, second] = runs as [(typeof runs)[0], (typeof runs)[0], (typeof runs)[0]];
        expect(cold.calls).toBeGreaterThan(0);
        // The first repeat: nothing it asks was asked before in these words.
        expect(first.hits).toBe(0);
        expect(first.cachedCalls).toBe(0);
        // The second repeat: the first repeat's understanding question again, answered without the model, and fewer calls reach it.
        expect(second.hits, JSON.stringify(runs)).toBeGreaterThan(0);
        expect(second.cachedCalls).toBeGreaterThan(0);
        expect(second.calls).toBeLessThan(first.calls);
    } finally {
        await host.stop();
        await p.stop();
    }
}, 900_000);
