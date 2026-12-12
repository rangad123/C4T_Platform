/**
 * Identical cacheable AI questions asked at the same time in one process (platform/ai/llm-response-cache.ts `once`): the model is asked once
 * and the answer kept once; a failure is never handed to the others (each asks for itself); a caller that gives up leaves the call that
 * is being made alone; a question no longer in flight is asked normally. Scripted models, a real store.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { loadConfig } from "../../../src/config.js";
import type { LlmClient } from "../../../src/engine/llm/provider.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { JobResponseCache, ResponseCacheStore } from "../../../src/platform/ai/llm-response-cache.js";
import { runnerCall } from "../../../src/platform/ai/llm-response-cache-runner.js";

const Answer = z.object({ pages: z.array(z.object({ path: z.string(), purpose: z.string() })) });
const ANSWER = { pages: [{ path: "/cart", purpose: "Shows the basket" }] };
const ask = { system: "You read pages.", prompt: "Pages: /cart", schema: Answer, purpose: "analysis" as const, cacheAs: "understanding" as const };

let dir: string;
let platform: Platform;
let n = 0;
const project = () => (platform.repo.createProject({ name: `sf${++n}` }) as { id: string }).id;
const cacheOf = (projectId: string) => new JobResponseCache({ store: new ResponseCacheStore(platform.db.sql), projectId, jobId: `j${++n}`, secrets: [], modelName: "m" });
const rows = (projectId: string) => platform.db.all("SELECT cache_key FROM llm_response_cache WHERE project_id = ?", projectId);

/** A model call that waits until `release` is called; `fail` makes the next waiting call throw. */
function slowModel() {
    const s = { calls: 0, release: () => undefined as void, fail: false };
    const client: LlmClient = {
        modelName: "m",
        model: undefined as never,
        usage: { inputTokens: 0, outputTokens: 0 },
        text: async () => "",
        object: (async () => {
            s.calls++;
            const fail = s.fail;
            s.fail = false;
            await new Promise<void>((r) => (s.release = r));
            if (fail) throw new Error("provider failed");
            return ANSWER;
        }) as LlmClient["object"],
    };
    return { s, client };
}
const tick = () => new Promise((r) => setTimeout(r, 20));

beforeAll(() => {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY", "LLM_RESPONSE_CACHE"]) process.env[k] = "";
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-cache-sf-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", LLM_PROVIDER: "anthropic", LLM_API_KEY: "sk-test-not-real-0123456789", LLM_MODEL: "m", SECRET_KEY: "response-cache-sf-secret-0123456789" } as never));
});
afterAll(() => {
    platform.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

describe("the same question at the same time", () => {
    it("three at once: one model call, one row, every caller gets the answer", async () => {
        const p = project();
        const { s, client } = slowModel();
        const caches = [cacheOf(p), cacheOf(p), cacheOf(p)];
        const all = Promise.all(caches.map((c) => c.wrap(client).object(ask)));
        await tick();
        s.release();
        expect(await all).toEqual([ANSWER, ANSWER, ANSWER]);
        expect(s.calls).toBe(1);
        expect(rows(p)).toHaveLength(1);
        expect(caches.map((c) => c.counts.hits).reduce((a, b) => a + b, 0)).toBe(2);
    });

    it("the first caller's failure is its own: the others do not get it, and the next one asks the model itself", async () => {
        const p = project();
        const { s, client } = slowModel();
        s.fail = true;
        const leader = cacheOf(p).wrap(client).object(ask);
        await tick();
        const followers = [cacheOf(p).wrap(client).object(ask), cacheOf(p).wrap(client).object(ask)];
        await tick();
        s.release();
        await expect(leader).rejects.toThrow("provider failed");
        await tick();
        // One follower asked for itself; the other waited for it and got its kept answer.
        s.release();
        expect(await Promise.all(followers)).toEqual([ANSWER, ANSWER]);
        expect(s.calls).toBe(2);
        expect(rows(p)).toHaveLength(1);
    });

    it("a caller that gives up leaves the call being made alone; it is kept, and another project never waits for it", async () => {
        const p = project();
        const { s, client } = slowModel();
        const leader = cacheOf(p).wrap(client).object(ask);
        await tick();
        const quit = new AbortController();
        const follower = Promise.race([cacheOf(p).wrap(client).object(ask), new Promise((_, no) => quit.signal.addEventListener("abort", () => no(new Error("gave up"))))]);
        quit.abort();
        await expect(follower).rejects.toThrow("gave up");
        // Another project's same question is asked at once, not after this one.
        const other = slowModel();
        const elsewhere = cacheOf(project()).wrap(other.client).object(ask);
        await tick();
        expect(other.s.calls).toBe(1);
        other.s.release();
        await elsewhere;
        s.release();
        expect(await leader).toEqual(ANSWER);
        expect(s.calls).toBe(1);
        expect(rows(p)).toHaveLength(1);
    });

    it("two runner calls at once: the model is asked once", async () => {
        const p = project();
        const options = { prompt: [{ role: "user", content: [{ type: "text", text: "Candidate requirements: [R-1]" }] }], responseFormat: { type: "json" } };
        const text = JSON.stringify({ requirements: [{ id: "R-1", text: "A shopper can empty the basket", kind: "functional" }] });
        let generated = 0;
        let release: () => void = () => undefined;
        const generate = async () => {
            generated++;
            await new Promise<void>((r) => (release = r));
            return { content: [{ type: "text", text }], finishReason: { unified: "stop" }, usage: { inputTokens: { total: 9 }, outputTokens: { total: 3 } } };
        };
        const both = Promise.all([runnerCall(cacheOf(p), "requirements", "planning", options, generate), runnerCall(cacheOf(p), "requirements", "planning", options, generate)]);
        await tick();
        release();
        expect((await both).map((r) => r.hit)).toEqual([false, true]);
        expect(generated).toBe(1);
    });
});

describe("different questions at the same time", () => {
    it("each kept answer carries its own tokens, not those of a call that ended meanwhile", async () => {
        const p = project();
        const usage = { inputTokens: 0, outputTokens: 0 };
        const releases: Record<string, () => void> = {};
        const client: LlmClient = {
            modelName: "m",
            model: undefined as never,
            usage,
            text: async () => "",
            object: (async ({ prompt }: { prompt: string }) => {
                await new Promise<void>((r) => (releases[prompt[0]!] = r));
                usage.inputTokens += 1_000;
                return ANSWER;
            }) as LlmClient["object"],
        };
        // About 1,000 tokens each (4 characters a token), as the provider reports them.
        const prompt = (c: string) => c + "x".repeat(4_000 - ask.system.length - 1);
        const llm = cacheOf(p).wrap(client);
        const a = llm.object({ ...ask, prompt: prompt("A") });
        const b = llm.object({ ...ask, prompt: prompt("B") });
        await tick();
        releases.B!();
        await b;
        releases.A!();
        await a;
        expect(platform.db.all<{ input_tokens: number }>("SELECT input_tokens FROM llm_response_cache WHERE project_id = ?", p).map((r) => r.input_tokens)).toEqual([1_000, 1_000]);
    });
});
