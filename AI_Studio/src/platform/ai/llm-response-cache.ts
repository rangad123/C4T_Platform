/**
 * The AI response cache (sheet #8 b2): a call that reads something and describes it (engine/llm/response-cache-calls.ts), asked again in
 * the same project with exactly the same question, gets the answer kept from the first time instead of a new model call.
 *
 * Where it sits: around a job's model client, outside the usage meter (job-runner.ts `jobLlm`), so a stored answer is never a model call,
 * never counts against a limit and is counted on its own (`ai_usage.cached_calls`, with the tokens it saved). An exploration on a runner
 * sends its calls to the platform (explore-llm.ts), which answers from the same cache; the runner never sees a key or a stored answer of
 * another project.
 *
 * The rules:
 *  - only the allowed calls (response-cache-calls.ts), and on a runner only a structured call without tools and without images; a
 *    screenshot review (`imageObject` with cacheAs "vision") is keyed by the sha256 of its picture, never the picture itself;
 *  - the key is a sha256 over the project, the call and its version, the system text, the prompt, the answer's schema and the answer
 *    size, and the AI's own models (answerersOf); any byte different misses. Not the key: every key of a project shares its answers, whoever
 *    runs it, but an answer
 *    is given only to the same models, so choosing a better model is never served a weaker one's answer;
 *  - rows are read and written by project id: one project never reads another's, even for the same bytes;
 *  - only an answer that passed its schema is kept, never a failed, refused, cut or empty one; and only when the run's secrets and the
 *    shared redaction patterns (redact-text.ts) find nothing in it: an answer that would need masking is not kept at all, so a stored
 *    answer is always exactly the answer the model gave; nor an answer that was salvaged, made partial or had items dropped
 *    (json-tolerance.ts), nor one a fallback model gave;
 *  - the same question asked twice at once in one process is asked of the model once (`once`); a failure is never shared;
 *  - 14 days from when it was made, then asked again; per project at most RESPONSE_CACHE_LIMITS (least recently used go first);
 *  - removed with the project and by "Forget what we learned" (memory-store.ts); off for the server with LLM_RESPONSE_CACHE=false and
 *    for a run with `responseCache: false` or "Explore everything again" (`fullExploration`).
 * Nothing here may break a job: a cache that cannot be read or written is a miss. A runner's calls: llm-response-cache-runner.ts.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { wrapLanguageModel, type LanguageModel } from "ai";
import { z } from "zod";
import type { Config } from "../../config.js";
import type { EngineEvent } from "../../engine/context.js";
import type { LlmClient } from "../../engine/llm/provider.js";
import { answeredSlot } from "../../engine/llm/resilience.js";
import { configuredFastModel, configuredPlanningModel } from "../../engine/llm/routing.js";
import { isResponseCacheCall, RESPONSE_CACHE_CALLS, type ResponseCacheCall } from "../../engine/llm/response-cache-calls.js";
import { envSwitch } from "../../engine/llm/without-ai.js";
import { estimateTokens, type UsageBilling } from "../../engine/llm/usage.js";
import { IMAGE_TOKENS } from "../../engine/llm/metered.js";
import type { WorkAi } from "./config.js";
import type { Db } from "../db/db.js";
import { maskValue } from "../secrets/redact-text.js";
import type { Sql } from "../db/sql.js";
import { usageStoreFor } from "./usage-store.js";

/** Migration slot 68. */
export const RESPONSE_CACHE_MIGRATION = `
CREATE TABLE llm_response_cache (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    cache_key TEXT NOT NULL,              -- sha256 (hex) of the project and the whole question: never the question itself
    call_id TEXT NOT NULL,                -- which allowed call (response-cache-calls.ts)
    answer_json TEXT NOT NULL,            -- the answer as the schema read it, after the redaction check
    bytes INTEGER NOT NULL,
    input_tokens INTEGER NOT NULL DEFAULT 0,   -- what the answer took when it was made: the tokens a later use saves
    output_tokens INTEGER NOT NULL DEFAULT 0,
    hits INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    last_used_at TEXT NOT NULL,
    PRIMARY KEY (project_id, cache_key)
);
CREATE INDEX idx_llm_response_cache_used ON llm_response_cache(project_id, last_used_at);
ALTER TABLE ai_usage ADD COLUMN cached_calls INTEGER NOT NULL DEFAULT 0;
ALTER TABLE ai_usage ADD COLUMN saved_input_tokens INTEGER NOT NULL DEFAULT 0;
ALTER TABLE ai_usage ADD COLUMN saved_output_tokens INTEGER NOT NULL DEFAULT 0;
`;

/** How long an answer is given again, from when it was made. */
export const RESPONSE_CACHE_TTL_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * Per project: an exploration at the Thorough level makes up to about 130 allowed calls (one understanding call, the rule reading of up
 * to three sources, documentation pages, the requirements), most of them a few KB to a few tens of KB. 1,000 answers and 20 MB keep about
 * seven explorations' worth of different questions for the 14 days; one answer over 512 KB is not kept.
 */
export const RESPONSE_CACHE_LIMITS = { entries: 1000, bytes: 20 * 1024 * 1024, entryBytes: 512 * 1024 } as const;

/** Bumped when the key's make-up changes, so keys of the old make-up are never matched (3: the AI left the key, 2026-12-07). */
const KEY_FORMAT = 3;

/** The server's switch: on unless LLM_RESPONSE_CACHE says off. */
export const responseCacheOn = (cfg: Partial<Pick<Config, "LLM_RESPONSE_CACHE">> | undefined): boolean => envSwitch(cfg?.LLM_RESPONSE_CACHE);

/** The event a used answer writes (the knowledge view and the repeat-run benchmark count it). */
export const RESPONSE_CACHE_HIT = "response_cache_hit";

/** JSON with object keys in order, so equal values always give equal text. Undefined members are left out, as JSON does. */
export function canonicalJson(v: unknown): string {
    const walk = (x: unknown): unknown => {
        if (x instanceof Uint8Array) return { $bytes: Buffer.from(x).toString("base64") };
        if (Array.isArray(x)) return x.map(walk);
        if (x && typeof x === "object") {
            const o = x as Record<string, unknown>;
            return Object.fromEntries(
                Object.keys(o)
                    .filter((k) => o[k] !== undefined)
                    .sort()
                    .map((k) => [k, walk(o[k])]),
            );
        }
        return x;
    };
    return JSON.stringify(walk(v)) ?? "null";
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const sha256Bytes = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

interface Row {
    answer_json: string;
    input_tokens: number;
    output_tokens: number;
    created_at: string;
}

/** The stored answers, always by project. */
export class ResponseCacheStore {
    constructor(
        private readonly sql: Sql,
        private readonly now: () => number = Date.now,
        private readonly limits: { entries: number; bytes: number; entryBytes: number } = RESPONSE_CACHE_LIMITS,
    ) {}

    /** The answer under this key in this project, if it is younger than the time limit (an older one is removed). */
    async get(projectId: string, key: string): Promise<{ answer: unknown; inputTokens: number; outputTokens: number } | undefined> {
        const r = await this.sql.get<Row>("SELECT answer_json, input_tokens, output_tokens, created_at FROM llm_response_cache WHERE project_id = ? AND cache_key = ?", projectId, key);
        if (!r) return undefined;
        if (!(this.now() - Date.parse(r.created_at) < RESPONSE_CACHE_TTL_MS)) {
            await this.sql.run("DELETE FROM llm_response_cache WHERE project_id = ? AND cache_key = ?", projectId, key);
            return undefined;
        }
        await this.sql.run("UPDATE llm_response_cache SET hits = hits + 1, last_used_at = ? WHERE project_id = ? AND cache_key = ?", new Date(this.now()).toISOString(), projectId, key);
        return { answer: JSON.parse(r.answer_json), inputTokens: Number(r.input_tokens), outputTokens: Number(r.output_tokens) };
    }

    /** Keep an answer; then the project's expired answers go, and the least recently used ones until it is within its limits. */
    async put(projectId: string, key: string, call: ResponseCacheCall, answer: unknown, tokens: { input: number; output: number }): Promise<boolean> {
        const json = JSON.stringify(answer);
        const bytes = Buffer.byteLength(json);
        if (bytes > this.limits.entryBytes) return false;
        const at = new Date(this.now()).toISOString();
        await this.sql.run(
            `INSERT INTO llm_response_cache (project_id, cache_key, call_id, answer_json, bytes, input_tokens, output_tokens, hits, created_at, last_used_at)
             VALUES (?,?,?,?,?,?,?,0,?,?)
             ON CONFLICT (project_id, cache_key) DO UPDATE SET call_id = excluded.call_id, answer_json = excluded.answer_json, bytes = excluded.bytes,
                input_tokens = excluded.input_tokens, output_tokens = excluded.output_tokens, created_at = excluded.created_at, last_used_at = excluded.last_used_at`,
            projectId,
            key,
            call,
            json,
            bytes,
            Math.max(0, Math.round(tokens.input)),
            Math.max(0, Math.round(tokens.output)),
            at,
            at,
        );
        await this.trim(projectId);
        return true;
    }

    private async trim(projectId: string): Promise<void> {
        await this.sql.run("DELETE FROM llm_response_cache WHERE project_id = ? AND created_at < ?", projectId, new Date(this.now() - RESPONSE_CACHE_TTL_MS).toISOString());
        const rows = await this.sql.all<{ cache_key: string; bytes: number }>("SELECT cache_key, bytes FROM llm_response_cache WHERE project_id = ? ORDER BY last_used_at DESC, created_at DESC, cache_key", projectId);
        let count = 0;
        let bytes = 0;
        const drop: string[] = [];
        for (const r of rows) {
            count++;
            bytes += Number(r.bytes);
            if (count > this.limits.entries || bytes > this.limits.bytes) drop.push(r.cache_key);
        }
        for (const key of drop) await this.sql.run("DELETE FROM llm_response_cache WHERE project_id = ? AND cache_key = ?", projectId, key);
    }

    /** Every answer kept for a project ("Forget what we learned"). Returns how many went. */
    async clear(projectId: string): Promise<number> {
        return (await this.sql.run("DELETE FROM llm_response_cache WHERE project_id = ?", projectId)).changes;
    }

    async count(projectId: string): Promise<number> {
        return Number((await this.sql.get<{ n: number }>("SELECT COUNT(*) AS n FROM llm_response_cache WHERE project_id = ?", projectId))?.n ?? 0);
    }
}

/**
 * The models whose answers may be kept: a key configuration's model and fast model; the server's key its main model and, for a job
 * (`routed`, llm-routing.ts), its fast and planning models. An answer that came from any other model (a fallback answered) is not kept.
 * They are part of the answer's key (the same models through any key share answers), and keep a fallback's answer out.
 */
export function answerersOf(config: Config, ai: Pick<WorkAi, "source" | "configuration">, modelName: string, routed: boolean): string[] {
    const c = ai.configuration;
    const models = ai.source === "configuration" && c ? [c.model, c.fastModel, c.planningModel] : [modelName, routed ? configuredFastModel(config).model : null, routed ? configuredPlanningModel(config).model : null];
    return models.filter((m): m is string => typeof m === "string" && m.length > 0);
}

/** Why an answer was not kept (counted in the job's summary). */
export type NotKept = "masking" | "salvaged" | "fallback" | "tooBig" | "unreadable";

/** The event a job writes at its end with what the cache did for it (lookups, hits, misses, answers not kept and why). */
export const RESPONSE_CACHE_SUMMARY = "response_cache_summary";

export interface JobResponseCacheOptions {
    store: ResponseCacheStore;
    projectId: string;
    jobId: string;
    /** The models whose answers may be kept (answerersOf); an answer from another one (a fallback) is not kept. Missing = any. */
    answerers?: readonly string[];
    /** The run's own secrets (sign-in passwords, tokens): an answer that holds one is not kept. */
    secrets: readonly string[];
    /** Writes the cached-call counts (usage-store.ts addUsage). */
    addUsage?: (d: { jobId: string; projectId: string; purpose: string; model: string; at: Date; calls: number; failedCalls: number; inputTokens: number; outputTokens: number; images: number; estimatedCalls: number; cachedCalls: number; savedInputTokens: number; savedOutputTokens: number; billing?: UsageBilling }) => void;
    billing?: UsageBilling;
    emit?: (e: EngineEvent) => void;
    /** The model name usage rows carry. */
    modelName: string;
}

type ObjectArgs = Parameters<LlmClient["object"]>[0];
type ImageArgs = Parameters<NonNullable<LlmClient["imageObject"]>>[0];

/** Which model answered the call the cache is making (and whether routing fell back to it): written by `observeAnswers`, inside the usage meter, read by the cache outside it. */
const answeredBy = new AsyncLocalStorage<{ model?: string; fallback?: boolean }>();

/**
 * Identical cacheable questions asked at the same time in one process (per project and key): the first asks the model, the others wait for
 * it and then read the stored answer. Only cacheable lookups enter; an entry goes when its call ends, whatever the outcome.
 */
const inFlight = new Map<string, { done: Promise<void> }>();

/**
 * The client the meter wraps, as the cache needs it: a call the cache makes learns which model answered it (resilience.ts writes that into
 * the meter's slot, which the cache outside the meter cannot see). Every other call passes through untouched.
 */
function observeAnswers(inner: LlmClient): LlmClient {
    const observe = async <T>(run: () => PromiseLike<T>): Promise<T> => {
        const mine = answeredBy.getStore();
        if (!mine) return run();
        const parent = answeredSlot.getStore();
        const slot: { model?: string; fallback?: boolean } = {};
        try {
            return await answeredSlot.run(slot, run);
        } finally {
            if (slot.fallback) mine.fallback = true;
            if (slot.model) {
                mine.model = slot.model;
                // The meter's own slot still learns it (usage is recorded per answering model).
                if (parent) parent.model = slot.model;
            }
        }
    };
    let wrappedModel: LanguageModel | undefined;
    const out: LlmClient = {
        modelName: inner.modelName,
        usage: inner.usage,
        get model(): LanguageModel {
            if (wrappedModel) return wrappedModel;
            const real = inner.model;
            wrappedModel = typeof real === "string" || !real || real.specificationVersion !== "v3" ? real : wrapLanguageModel({ model: real, middleware: { specificationVersion: "v3", wrapGenerate: ({ doGenerate }) => observe(doGenerate) } });
            return wrappedModel;
        },
        text: (args) => inner.text(args),
        object: ((args: ObjectArgs) => observe(() => inner.object(args))) as LlmClient["object"],
    };
    if (typeof inner.imageObject === "function") out.imageObject = ((args: ImageArgs) => observe(() => inner.imageObject!(args))) as LlmClient["imageObject"];
    if (typeof inner.setEventSink === "function") out.setEventSink = (fn) => inner.setEventSink!(fn);
    return out;
}

const structuredLosses = (u: LlmClient["usage"]) => {
    const s = u.structured;
    return (s?.salvaged ?? 0) + (s?.partial ?? 0) + (s?.itemsDropped ?? 0);
};

/** One job's view of the cache: its project, its AI's own models, its secrets. */
export class JobResponseCache {
    readonly counts = { lookups: 0, hits: 0, kept: 0, notKept: { masking: 0, salvaged: 0, fallback: 0, tooBig: 0, unreadable: 0 } as Record<NotKept, number> };

    /** Calls of this cache's client in flight, and how many have started (measured). */
    private inflight = 0;
    private starts = 0;

    constructor(private readonly o: JobResponseCacheOptions) {}

    /**
     * Runs one model call. `alone`: no other call of this client ran at any moment of it, so the change of the shared usage counters is
     * this call's own; otherwise another call's tokens would be counted in, and the caller keeps an estimate (as the meter does).
     */
    private async measured<T>(run: () => Promise<T>): Promise<{ value: T; alone: boolean }> {
        const overlapped = this.inflight > 0;
        const startNo = ++this.starts;
        this.inflight++;
        try {
            const value = await run();
            return { value, alone: !overlapped && this.starts === startNo };
        } finally {
            this.inflight--;
        }
    }

    key(call: ResponseCacheCall, kind: "client" | "runner", question: unknown): string {
        // The models, in no particular order: the same models through another key share the answer.
        const models = this.o.answerers ? [...new Set(this.o.answerers)].sort() : undefined;
        return sha256(canonicalJson({ format: KEY_FORMAT, project: this.o.projectId, call, version: RESPONSE_CACHE_CALLS[call].version, kind, question, ...(models ? { models } : {}) }));
    }

    /** Kept only when nothing in it needs masking: a stored answer is always exactly what the model said. */
    clean(value: unknown): boolean {
        try {
            return canonicalJson(maskValue(value, this.o.secrets)) === canonicalJson(value);
        } catch {
            return false;
        }
    }

    async lookup(key: string): Promise<{ answer: unknown; inputTokens: number; outputTokens: number } | undefined> {
        try {
            return await this.o.store.get(this.o.projectId, key);
        } catch (e) {
            console.warn("[ai-cache] read failed:", e instanceof Error ? e.message : e);
            return undefined;
        }
    }

    async keep(key: string, call: ResponseCacheCall, answer: unknown, tokens: { input: number; output: number }): Promise<void> {
        try {
            if (await this.o.store.put(this.o.projectId, key, call, answer, tokens)) this.counts.kept++;
            else this.counts.notKept.tooBig++;
        } catch (e) {
            console.warn("[ai-cache] write failed:", e instanceof Error ? e.message : e);
        }
    }

    /** Counts an answer not kept, and why. */
    skip(why: NotKept): void {
        this.counts.notKept[why]++;
    }

    /**
     * The model that answered is one of the AI's own models (answerersOf) and the one routing chose for the call, not a fallback: its answer
     * may be kept. The main model answering for a failed planning model is a fallback too: kept, it would be given to the planning model's calls.
     */
    answeredByOwnModel(answered: { model?: string; fallback?: boolean }): boolean {
        if (answered.fallback) return false;
        return !answered.model || !this.o.answerers || this.o.answerers.includes(answered.model);
    }

    used(call: ResponseCacheCall, purpose: string, hit: { inputTokens: number; outputTokens: number }): void {
        try {
            this.o.addUsage?.({ jobId: this.o.jobId, projectId: this.o.projectId, purpose, model: this.o.modelName, at: new Date(), calls: 0, failedCalls: 0, inputTokens: 0, outputTokens: 0, images: 0, estimatedCalls: 0, cachedCalls: 1, savedInputTokens: hit.inputTokens, savedOutputTokens: hit.outputTokens, ...(this.o.billing ? { billing: this.o.billing } : {}) });
        } catch {
            // Counting must never break a job.
        }
        try {
            this.o.emit?.({ stage: "analysis", kind: RESPONSE_CACHE_HIT, message: `The AI's answer about ${RESPONSE_CACHE_CALLS[call].label} was the same question as an earlier one, so that answer was used and no AI call was made.`, data: { call } });
        } catch {
            // Telling the job is best effort.
        }
    }

    /**
     * One cacheable question: the stored answer (`hit`, which counts and returns it, or undefined), else `make` asks the model and keeps
     * what may be kept, with `answered` telling it which model answered. An identical question already being asked in this process is
     * waited for first; a failure is never shared (the next caller asks for itself).
     */
    async once<T>(key: string, hit: () => Promise<{ value: T } | undefined>, make: (answered: { model?: string; fallback?: boolean }) => Promise<T>): Promise<T> {
        this.counts.lookups++;
        const k = `${this.o.projectId}\u0000${key}`;
        for (;;) {
            const going = inFlight.get(k);
            if (going) await going.done;
            const h = await hit();
            if (h) {
                this.counts.hits++;
                return h.value;
            }
            if (!inFlight.has(k)) break;
        }
        const answered: { model?: string; fallback?: boolean } = {};
        const run = answeredBy.run(answered, () => make(answered));
        const done = run.then(
            () => undefined,
            () => undefined,
        );
        const entry = { done };
        inFlight.set(k, entry);
        try {
            return await run;
        } finally {
            if (inFlight.get(k) === entry) inFlight.delete(k);
        }
    }

    /** What the cache did for this job, as one event; nothing when the job asked nothing cacheable. */
    summary(): EngineEvent | undefined {
        const c = this.counts;
        if (c.lookups === 0) return undefined;
        const notKept = Object.values(c.notKept).reduce((s, n) => s + n, 0);
        return {
            stage: "orchestration",
            kind: RESPONSE_CACHE_SUMMARY,
            message: `${c.hits} of ${c.lookups} AI questions that may reuse an answer were answered from an earlier answer; ${c.kept} new ${c.kept === 1 ? "answer was" : "answers were"} kept for next time${notKept ? ` and ${notKept} not kept` : ""}.`,
            data: { lookups: c.lookups, hits: c.hits, misses: c.lookups - c.hits, kept: c.kept, notKept: { ...c.notKept } },
        };
    }

    /**
     * A model client whose allowed structured calls are answered from the cache when they can be. `meter` wraps the client in between (the
     * usage meter): the cache sits outside it, so a stored answer is no model call.
     */
    wrap(raw: LlmClient, meter: (c: LlmClient) => LlmClient = (c) => c): LlmClient {
        if (raw.modelName === "unavailable") return meter(raw);
        const inner = meter(observeAnswers(raw));
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        const cache = this;
        const wrapped: LlmClient = {
            modelName: inner.modelName,
            usage: inner.usage,
            get model() {
                return inner.model;
            },
            text: async (args) => (await cache.measured(() => inner.text(args))).value,
            object: (async (args: ObjectArgs) => {
                const call = args.cacheAs;
                if (!isResponseCacheCall(call)) return (await cache.measured(() => inner.object(args))).value;
                let key: string;
                try {
                    key = cache.key(call, "client", { system: args.system, prompt: args.prompt, schema: z.toJSONSchema(args.schema, { unrepresentable: "any", io: "output" }), maxOutputTokens: args.maxOutputTokens ?? null });
                } catch {
                    return inner.object(args);
                }
                const hit = async () => {
                    const found = await cache.lookup(key);
                    const read = found ? args.schema.safeParse(found.answer) : undefined;
                    if (!found || !read?.success) return undefined;
                    cache.used(call, args.purpose ?? "other", found);
                    return { value: read.data };
                };
                return cache.once(key, hit, async (answered) => {
                    const before = { input: inner.usage.inputTokens, output: inner.usage.outputTokens, lost: structuredLosses(inner.usage) };
                    // A failed or refused call throws here and keeps nothing.
                    const { value: answer, alone } = await cache.measured(() => inner.object(args));
                    // An answer json-tolerance.ts salvaged, made partial or dropped items from is not the whole answer: not kept.
                    if (structuredLosses(inner.usage) !== before.lost) {
                        cache.skip("salvaged");
                        return answer;
                    }
                    if (!cache.answeredByOwnModel(answered)) {
                        cache.skip("fallback");
                        return answer;
                    }
                    // Kept only when reading the stored text with the schema gives back this same answer, and nothing in it needs masking.
                    let again: unknown;
                    try {
                        const read = args.schema.safeParse(JSON.parse(JSON.stringify(answer)));
                        again = read.success ? read.data : undefined;
                    } catch {
                        again = undefined;
                    }
                    if (again === undefined || canonicalJson(again) !== canonicalJson(answer)) cache.skip("unreadable");
                    else if (!cache.clean(answer)) cache.skip("masking");
                    else await cache.keep(key, call, answer, alone ? { input: inner.usage.inputTokens - before.input, output: inner.usage.outputTokens - before.output } : { input: estimateTokens(args.system + args.prompt), output: estimateTokens(JSON.stringify(answer)) });
                    return answer;
                });
            }) as LlmClient["object"],
        };
        // A screenshot review: the same picture (by its sha256) with the same question in the same project gets the kept verdict.
        if (typeof inner.imageObject === "function")
            wrapped.imageObject = (async (args: ImageArgs) => {
                if (args.cacheAs !== "vision") return (await cache.measured(() => inner.imageObject!(args))).value;
                let key: string;
                try {
                    key = cache.key("vision", "client", { system: args.system, prompt: args.prompt, images: args.images.map((i) => sha256Bytes(i.data)), schema: z.toJSONSchema(args.schema, { unrepresentable: "any", io: "output" }), maxOutputTokens: args.maxOutputTokens ?? null });
                } catch {
                    return inner.imageObject!(args);
                }
                const hit = async () => {
                    const found = await cache.lookup(key);
                    const read = found ? args.schema.safeParse(found.answer) : undefined;
                    if (!found || !read?.success) return undefined;
                    cache.used("vision", args.purpose ?? "vision", found);
                    return { value: read.data };
                };
                return cache.once(key, hit, async (answered) => {
                    const before = { input: inner.usage.inputTokens, output: inner.usage.outputTokens };
                    const { value: answer, alone } = await cache.measured(() => inner.imageObject!(args));
                    if (!cache.answeredByOwnModel(answered)) cache.skip("fallback");
                    else if (!args.schema.safeParse(answer).success) cache.skip("unreadable");
                    else if (!cache.clean(answer)) cache.skip("masking");
                    else await cache.keep(key, "vision", answer, alone ? { input: inner.usage.inputTokens - before.input, output: inner.usage.outputTokens - before.output } : { input: estimateTokens(args.system + args.prompt) + args.images.length * IMAGE_TOKENS, output: estimateTokens(JSON.stringify(answer)) });
                    return answer;
                });
            }) as LlmClient["imageObject"];
        if (typeof inner.setEventSink === "function") wrapped.setEventSink = (fn) => inner.setEventSink!(fn);
        return wrapped;
    }
}

/**
 * The cache for AI work a person starts outside a job (a route: reading requirements with AI, a manual analysis), on that person's AI
 * (ai-config.ts personLlm's `ai`): the same project scope and rules as a job's. `purposeId` is the id the work's usage rows
 * carry (`requirements-<uuid>`, `analysis-<uuid>`). Null when the cache is off or there is no AI. Use: `cache.wrap(llm, (c) => meter.wrap(c))`.
 */
export function personResponseCache(
    deps: { db: Db; config: Config },
    o: { projectId: string; ai: Pick<WorkAi, "source" | "configuration" | "blocked" | "billing">; llm: LlmClient; purposeId: string; secrets?: readonly string[] },
): JobResponseCache | null {
    if (!responseCacheOn(deps.config) || o.ai.blocked || o.ai.source === "blocked" || o.llm.modelName === "unavailable") return null;
    try {
        const answerers = answerersOf(deps.config, o.ai, o.llm.modelName, false);
        const usage = usageStoreFor(deps.db, deps.config);
        return new JobResponseCache({
            store: new ResponseCacheStore(deps.db.sql),
            projectId: o.projectId,
            jobId: o.purposeId,
            answerers,
            secrets: o.secrets ?? [],
            addUsage: (d) => usage.addUsage(d),
            billing: o.ai.billing,
            modelName: o.llm.modelName,
        });
    } catch {
        return null;
    }
}
