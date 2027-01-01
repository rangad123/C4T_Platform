/**
 * LLM access for the engine.
 *
 * Provider factory adapted from autospec (MIT, Copyright (c) 2024 Zach Blume — src/ai.ts),
 * extended with env-driven provider/model selection and an OpenAI-compatible endpoint
 * (so self-hosted models can be used). See THIRD_PARTY_LICENSES.md.
 *
 * The engine only ever talks to the model through `LlmClient`; there is no mock mode.
 * If no credentials are configured, `assertConfigured()` fails the job with a clear error.
 */
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { generateText, jsonSchema, NoObjectGeneratedError, Output, zodSchema, type FinishReason, type JSONSchema7, type LanguageModel, type LanguageModelResponseMetadata, type LanguageModelUsage, type ModelMessage } from "ai";
import type { z } from "zod";
import type { Config } from "../../config.js";
import type { EngineEvent } from "../context.js";
import { classifyLlmError, isLlmCallError, LlmCallError, scrubDetail } from "./errors.js";
import { redactText } from "../../shared/redact-text.js";
import { candidates, tolerate } from "./json-tolerance.js";
import { isResilientModel, ResilientModel, SHORT_ANSWER_TOKENS, type ChainEntry, type ModelV3, type OwnKeyHandling, type ResiliencePolicy, type ResilientOptions } from "./resilience.js";
import type { LlmPurpose } from "./usage.js";
import type { ResponseCacheCall } from "./response-cache-calls.js";
import { addUsage, cacheKeyTag, cachePlan, promptCacheSetting, SHARED_PREFIX_TAG } from "./prompt-cache.js";
import { LOW_EFFORT_TAG, openRouterReasoningFetch, withLowEffort, withThinkingRoom } from "./effort.js";

export type LlmProviderId = Config["LLM_PROVIDER"];
export const LLM_PROVIDERS: readonly LlmProviderId[] = ["anthropic", "openai", "google", "openai-compatible"];

const DEFAULT_MODELS: Record<string, string> = {
    anthropic: "claude-sonnet-5-5",
    openai: "gpt-5.4",
    google: "gemini-2.5-flash",
    "openai-compatible": "llama3.1",
};

/** The model a provider starts with when none is named. */
export const defaultModelOf = (provider: LlmProviderId): string => DEFAULT_MODELS[provider]!;
const mainModelOf = (cfg: Config): string => cfg.LLM_MODEL ?? defaultModelOf(cfg.LLM_PROVIDER);

/**
 * OpenAI's structured outputs default to strict mode, which forbids optional properties; the
 * engine's schemas (specs, steps, locators) use them. Non-strict keeps OpenAI and
 * OpenAI-compatible providers working; other providers ignore this key.
 */
export const PROVIDER_OPTIONS = { openai: { strictJsonSchema: false } } as const;

/**
 * Retries for every model call (the SDK backs off exponentially from ~2s, so 5 retries ride out about a
 * minute of network/DNS/rate-limit trouble). The SDK default of 2 lost whole scenarios to a short DNS
 * outage in a real run.
 */
export const LLM_MAX_RETRIES = 5;
/**
 * The longest answer one step of an agent loop (test writing, agent runs) may give: a few tool calls or a short report. Without a limit
 * the request asks for the model's whole output window (64,000 tokens and more), and OpenRouter refuses it with 402 "requires more credits,
 * or fewer max_tokens" as soon as the balance could not pay for that much, although a step really costs a small part of it.
 */
export const AGENT_STEP_MAX_OUTPUT_TOKENS = 4096;
export { SHORT_ANSWER_TOKENS };
/** Structured calls of these purposes ask for temperature 0 (the same input, the same reading), retried without it where a model refuses it. */
const STEADY_PURPOSES: ReadonlySet<string> = new Set(["planning", "analysis"]);

export interface Usage {
    /** All input tokens, cache reads and writes included (as every provider reports them). */
    inputTokens: number;
    outputTokens: number;
    /** Of the input: read from the provider's prompt cache. Present once a provider reported any (prompt-cache.ts). */
    cacheReadTokens?: number;
    /** Of the input: written to the provider's prompt cache. */
    cacheWriteTokens?: number;
    /** Structured answers that were not in the requested form at first and needed the one repair re-ask. */
    repairs?: number;
    /** How unusable structured answers were handled without a re-ask, and what was still lost (json-tolerance.ts); missing = none yet. */
    structured?: StructuredCounts;
}

/**
 * Per client (one job): answers made usable by removing wrapping (`cleaned`), by closing a cut-off list (`salvaged`), by dropping bad items
 * (`partial`), the items so dropped, calls that failed even after the re-ask (`failed`), and calls a caller split in smaller ones (`split`).
 */
export interface StructuredCounts {
    cleaned: number;
    salvaged: number;
    partial: number;
    itemsDropped: number;
    failed: number;
    split: number;
}

export function countStructured(usage: Usage, kind: keyof StructuredCounts, n = 1): void {
    const s = usage.structured ?? { cleaned: 0, salvaged: 0, partial: 0, itemsDropped: 0, failed: 0, split: 0 };
    // Written back whole: a routed client's counters (routing.ts combinedUsage) are a sum, and a field changed in place would be lost.
    usage.structured = { ...s, [kind]: s[kind] + n };
}

/**
 * A structured answer that is a list of independent items (`key`, a top-level array of the schema): an answer the schema refuses keeps its
 * valid items and drops the others, which are counted and told to `onDropped`. Never for objects whose items refer to each other.
 */
export interface StructuredItems {
    key: string;
    onDropped?: (count: number) => void;
    /** Every item is needed (a requirements list): a cut-off answer is never asked again for fewer items. */
    allNeeded?: boolean;
}

export interface LlmClient {
    readonly modelName: string;
    readonly model: LanguageModel;
    usage: Usage;
    /** Structured generation validated against a zod schema. */
    object<T extends z.ZodTypeAny>(args: {
        system: string;
        prompt: string;
        /**
         * The leading part of `prompt` that a series of calls of one job shares (the application summary of every planning call, say). It
         * is sent as a block of its own before the rest, so a provider's prompt cache can serve it to the next call (prompt-cache.ts). The
         * model reads the same text in the same order; when it is not a prefix of `prompt`, it is ignored.
         */
        cachePrefix?: string;
        schema: T;
        maxOutputTokens?: number;
        /** What the call is for; only used to label AI usage (see usage.ts). Never changes what is sent to the model. */
        purpose?: LlmPurpose;
        /** The answer is a list of independent items: keep the valid ones of an otherwise refused answer (see `StructuredItems`). */
        items?: StructuredItems;
        /**
         * The call may be answered from the platform's AI response cache (response-cache-calls.ts says which calls may): the same question
         * asked in the same project within the cache's time gets the stored answer. Never changes what is sent to the model.
         */
        cacheAs?: ResponseCacheCall;
        /**
         * The project and call family this call belongs to (the usage meter sets it): OpenAI gets a hash of it as `promptCacheKey`, so the
         * calls of one family share a cache shard (prompt-cache.ts). Never changes the question; other providers get nothing.
         */
        cacheKeyHint?: string;
    }): Promise<z.infer<T>>;
    text(args: {
        system: string;
        prompt: string;
        maxOutputTokens?: number;
        purpose?: LlmPurpose;
        /** "low": a short answer that needs little thinking; thinking models are asked to think little where the provider allows (effort.ts). A limit up to SHORT_ANSWER_TOKENS is low already. */
        effort?: "low";
        /** As `object`'s. */
        cacheKeyHint?: string;
        /** An answer cut off at `maxOutputTokens` throws a bad_output LlmCallError (CUT_OFF_DETAIL, the text so far as `partial`) instead of returning it. */
        cutOffFails?: boolean;
    }): Promise<string>;
    /**
     * Structured generation about one or more images (vision judgement). Optional so that a client without it counts as
     * "cannot look at images": callers must treat a missing method as unavailable, never as a pass.
     */
    imageObject?<T extends z.ZodTypeAny>(args: {
        system: string;
        prompt: string;
        images: LlmImage[];
        schema: T;
        /** Sent as 0 for judgements, so the same picture gets the same answer as far as the provider allows. */
        temperature?: number;
        maxOutputTokens?: number;
        purpose?: LlmPurpose;
        /** As `object`'s. */
        cacheKeyHint?: string;
        /** "vision": the platform's response cache may answer an identical picture and question (llm-response-cache.ts). */
        cacheAs?: ResponseCacheCall;
    }): Promise<z.infer<T>>;
    /**
     * Where the client tells the job about retries, fallbacks, paused providers and which model answered (ai-model-reliability.md).
     * Optional: scripted doubles and clients without a fallback chain have nothing to tell.
     */
    setEventSink?(emit: ((e: EngineEvent) => void) | undefined): void;
}

export interface LlmImage {
    data: Uint8Array;
    /** image/png or image/jpeg */
    mediaType: string;
}

export class LlmNotConfiguredError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "LlmNotConfiguredError";
    }
}

function resolveApiKey(cfg: Config): string | undefined {
    if (cfg.LLM_API_KEY) return cfg.LLM_API_KEY;
    switch (cfg.LLM_PROVIDER) {
        case "anthropic":
            return process.env.ANTHROPIC_API_KEY;
        case "openai":
            return process.env.OPENAI_API_KEY;
        case "google":
            return process.env.GOOGLE_GENERATIVE_AI_API_KEY;
        case "openai-compatible":
            return process.env.OPENAI_API_KEY ?? "not-needed";
    }
}

export function assertLlmConfigured(cfg: Config): void {
    if (!resolveApiKey(cfg)) {
        const envName = {
            anthropic: "ANTHROPIC_API_KEY",
            openai: "OPENAI_API_KEY",
            google: "GOOGLE_GENERATIVE_AI_API_KEY",
            "openai-compatible": "LLM_BASE_URL",
        }[cfg.LLM_PROVIDER];
        throw new LlmNotConfiguredError(
            `No credentials for LLM provider "${cfg.LLM_PROVIDER}". Set ${envName} (or LLM_API_KEY) before starting the platform.`,
        );
    }
    if (cfg.LLM_PROVIDER === "openai-compatible" && !cfg.LLM_BASE_URL) {
        throw new LlmNotConfiguredError("LLM_PROVIDER=openai-compatible requires LLM_BASE_URL.");
    }
}

/**
 * Client used when no credentials are configured: every call fails with a clear error. This lets
 * LLM-free work (OpenAPI-driven API tests, validation of existing specs) proceed while anything
 * that genuinely needs a model fails loudly instead of producing fake output.
 */
export function unavailableLlmClient(reason: string): LlmClient {
    const fail = (): never => {
        throw new LlmNotConfiguredError(reason);
    };
    return {
        modelName: "unavailable",
        get model(): LanguageModel {
            return fail();
        },
        usage: { inputTokens: 0, outputTokens: 0 },
        object: async () => fail(),
        text: async () => fail(),
        imageObject: async () => fail(),
    };
}

export function createLlmClientOrUnavailable(cfg: Config): LlmClient {
    try {
        return createLlmClient(cfg);
    } catch (e) {
        if (e instanceof LlmNotConfiguredError) return unavailableLlmClient(e.message);
        throw e;
    }
}

/**
 * The SDK model for one provider and model name. `baseURL` overrides the provider's address (custom endpoints, and tests' local fake).
 * `promptCache` (the switch, read at every call) adds the prompt-caching markers where the provider needs them (prompt-cache.ts).
 */
export function buildProviderModel(provider: LlmProviderId, modelName: string, o: { apiKey?: string; baseURL?: string; promptCache?: () => boolean; fetch?: typeof fetch }): LanguageModel {
    const tuned = (m: LanguageModel) => withThinkingRoom(withLowEffort(m, provider, modelName, o.baseURL), provider, modelName);
    if (!o.promptCache) return tuned(sdkModel(provider, modelName, o));
    const plan = cachePlan(provider, modelName, o.promptCache, o.fetch);
    return plan.wrap(tuned(sdkModel(provider, modelName, { ...o, fetch: plan.fetch ?? o.fetch })));
}

function sdkModel(provider: LlmProviderId, modelName: string, o: { apiKey?: string; baseURL?: string; fetch?: typeof fetch }): LanguageModel {
    const extra = { ...(o.baseURL ? { baseURL: o.baseURL } : {}), ...(o.fetch ? { fetch: o.fetch } : {}) };
    switch (provider) {
        case "anthropic":
            return createAnthropic({ apiKey: o.apiKey, ...extra })(modelName);
        case "openai":
            return createOpenAI({ apiKey: o.apiKey, ...extra })(modelName);
        case "google":
            return createGoogleGenerativeAI({ apiKey: o.apiKey, ...extra })(modelName);
        case "openai-compatible":
            // Chat Completions, not the Responses API the default factory uses: third-party
            // OpenAI-compatible gateways (OpenRouter, vLLM, Ollama, LM Studio) implement /chat/completions.
            return createOpenAI({ apiKey: o.apiKey, baseURL: o.baseURL, fetch: openRouterReasoningFetch(o.baseURL, o.fetch) }).chat(modelName);
    }
}

// ── fallback models ──────────────────────────────────────────────────────────

/** At most this many fallback models (each one can add a full set of retries to a bad call). */
export const MAX_FALLBACK_MODELS = 5;

export interface FallbackModel {
    provider: LlmProviderId;
    model: string;
    /** Whether the server has what this model needs (a key for its provider, an address for a custom endpoint). */
    ready: boolean;
    reason?: string;
}

const KEY_ENV: Record<LlmProviderId, string> = { anthropic: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY", google: "GOOGLE_GENERATIVE_AI_API_KEY", "openai-compatible": "OPENAI_API_KEY" };
const PROVIDER_LABEL: Record<LlmProviderId, string> = { anthropic: "Anthropic", openai: "OpenAI", google: "Google", "openai-compatible": "the custom endpoint" };

/**
 * `[provider:]model` entries separated by commas or new lines. The provider prefix is read only when it names a known provider, so
 * OpenRouter names with a colon ("meta-llama/llama-3.1-8b-instruct:free") stay whole. Without a prefix the primary's provider is meant.
 */
export function parseFallbackModels(input: string | readonly string[] | undefined, primary: LlmProviderId): Array<{ provider: LlmProviderId; model: string }> {
    const items = (typeof input === "string" ? input.split(/[,\n]/) : (input ?? [])).map((s) => s.trim()).filter(Boolean);
    const out: Array<{ provider: LlmProviderId; model: string }> = [];
    for (const item of items) {
        const i = item.indexOf(":");
        const prefix = i > 0 ? item.slice(0, i) : "";
        const known = (LLM_PROVIDERS as readonly string[]).includes(prefix);
        const entry = { provider: known ? (prefix as LlmProviderId) : primary, model: known ? item.slice(i + 1).trim() : item };
        if (!entry.model || entry.model.length > 200 || /[\s\u0000-\u001f]/.test(entry.model)) continue;
        if (out.some((o) => o.provider === entry.provider && o.model === entry.model)) continue;
        out.push(entry);
        if (out.length >= MAX_FALLBACK_MODELS) break;
    }
    return out;
}

/** The key for a provider: the primary's own key, or that provider's usual environment variable. */
function keyFor(cfg: Config, provider: LlmProviderId): string | undefined {
    if (provider === cfg.LLM_PROVIDER) return resolveApiKey(cfg);
    if (provider === "openai-compatible") return process.env.OPENAI_API_KEY ?? "not-needed";
    return process.env[KEY_ENV[provider]];
}

/** The reason for a fallback entry that names the main model itself. */
export const MAIN_ALREADY = "This is the main model already.";

/** Each fallback with whether it can be used on this server and, if not, why (never the key itself). */
export function describeFallbacks(cfg: Config, entries: ReadonlyArray<{ provider: LlmProviderId; model: string }>): FallbackModel[] {
    const primaryModel = mainModelOf(cfg);
    return entries.map((e) => {
        if (e.provider === cfg.LLM_PROVIDER && e.model === primaryModel) return { ...e, ready: false, reason: MAIN_ALREADY };
        if (e.provider === "openai-compatible" && !cfg.LLM_BASE_URL) return { ...e, ready: false, reason: "A custom endpoint needs LLM_BASE_URL on the server." };
        if (!keyFor(cfg, e.provider)) return { ...e, ready: false, reason: `The server has no key for ${PROVIDER_LABEL[e.provider]} (set ${KEY_ENV[e.provider]}).` };
        return { ...e, ready: true };
    });
}

/**
 * Where the fallback list comes from. The platform installs the Settings value (platform/ai/llm-health.ts); `undefined` from it means
 * "nobody set one in the app", and LLM_FALLBACK_MODELS from the environment is used.
 */
let fallbackSource: (() => string[] | undefined) | undefined;
export function setFallbackModelSource(fn: (() => string[] | undefined) | undefined): void {
    fallbackSource = fn;
}

/** The fallback list in force: Settings first, then the environment. */
export function configuredFallbacks(cfg: Config): { entries: Array<{ provider: LlmProviderId; model: string }>; source: "app" | "environment" | "none" } {
    let fromApp: string[] | undefined;
    try {
        fromApp = fallbackSource?.();
    } catch {
        fromApp = undefined;
    }
    if (fromApp !== undefined) return { entries: parseFallbackModels(fromApp, cfg.LLM_PROVIDER), source: "app" };
    const env = parseFallbackModels(cfg.LLM_FALLBACK_MODELS, cfg.LLM_PROVIDER);
    return { entries: env, source: env.length ? "environment" : "none" };
}

const intSetting = (v: string | undefined, min: number, max: number): number | undefined => {
    const n = Number((v ?? "").trim());
    return (v ?? "").trim() && Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : undefined;
};

/** Time limits and retries from the server's settings (an empty or unreadable value keeps the default). */
export function policyFromConfig(cfg: Config): Partial<ResiliencePolicy> {
    const p: Partial<ResiliencePolicy> = {};
    const attempts = intSetting(cfg.LLM_RETRY_ATTEMPTS, 1, 10);
    const timeout = intSetting(cfg.LLM_TIMEOUT_MS, 1000, 900_000);
    const deadline = intSetting(cfg.LLM_CALL_DEADLINE_MS, 1000, 3_600_000);
    if (attempts !== undefined) p.attempts = attempts;
    if (timeout !== undefined) p.attemptTimeoutMs = timeout;
    if (deadline !== undefined) p.deadlineMs = deadline;
    return p;
}

const breakerKeyOf = (provider: LlmProviderId, baseURL?: string) => (provider === "openai-compatible" || baseURL ? `${provider} ${baseURL ?? ""}`.trim() : provider);

export interface CreateClientOptions {
    /** Fallback models instead of the configured ones (the connection check passes [] to test the main model alone). */
    fallbacks?: ReadonlyArray<{ provider: LlmProviderId; model: string }>;
    resilience?: ResilientOptions;
    /** Address for every provider (tests point it at a local fake provider). Default: LLM_BASE_URL for custom endpoints only. */
    baseURLFor?: (provider: LlmProviderId) => string | undefined;
    /**
     * A key that is not the server's (a person's or an organisational AI key, platform/ai/config.ts): `id` keeps its failures from pausing the
     * provider for everyone else, and resilience.ts says the rest. Such a client is built with `fallbacks: []`.
     */
    ownKey?: OwnKeyHandling & { id: string };
    /** The `fetch` of this client's own models (an AI configuration's: no redirects, address checked at connection; platform/http/guarded-fetch.ts). */
    fetch?: typeof fetch;
}

function modelChain(cfg: Config, opts: CreateClientOptions): ChainEntry[] {
    const modelName = mainModelOf(cfg);
    const baseURLFor = opts.baseURLFor ?? ((p: LlmProviderId) => (p === "openai-compatible" ? cfg.LLM_BASE_URL : undefined));
    const entry = (provider: LlmProviderId, name: string): ChainEntry => {
        const baseURL = baseURLFor(provider);
        // Prompt caching (prompt-cache.ts): the switch is read at every call, so Settings applies without rebuilding the client.
        const promptCache = () => promptCacheSetting(cfg).enabled;
        return { name, provider, breakerKey: opts.ownKey ? `own ${opts.ownKey.id}` : breakerKeyOf(provider, baseURL), model: buildProviderModel(provider, name, { apiKey: keyFor(cfg, provider), baseURL, promptCache, ...(opts.fetch ? { fetch: opts.fetch } : {}) }) as ModelV3 };
    };
    const fallbacks = opts.fallbacks ?? configuredFallbacks(cfg).entries;
    // Fallbacks the server cannot use (no key, no address) are left out rather than failing every call that reaches them.
    const usable = describeFallbacks(cfg, fallbacks).filter((f) => f.ready);
    return [entry(cfg.LLM_PROVIDER, modelName), ...usable.map((f) => entry(f.provider, f.model))];
}

export function createLlmClient(cfg: Config, opts: CreateClientOptions = {}): LlmClient {
    assertLlmConfigured(cfg);
    const modelName = mainModelOf(cfg);
    const chain = modelChain(cfg, opts);
    const model = new ResilientModel(chain, { ...opts.resilience, ownKey: opts.ownKey, policy: { ...policyFromConfig(cfg), ...opts.resilience?.policy } });
    return llmClientFromModel(model, modelName);
}

/** Why `text({ cutOffFails })` failed: the answer, its thinking included, reached `maxOutputTokens`. */
export const CUT_OFF_DETAIL = "the answer was cut off at its length limit";

/** The note added to a prompt when an answer did not match the requested format: the one repair re-ask (a cut-off answer is asked to be shorter). */
export function repairNote(problem: string, cutOff = false): string {
    const shorter = cutOff ? " Give a shorter answer: at most half as many items, with short texts." : "";
    return `Your previous answer could not be used: ${problem}. Answer again with only the JSON object in the requested format, nothing else.${shorter}`;
}

/** Any JSON value, as a schema the providers accept (R-g): a key or item of an "any" object or list is a plain value. */
const JSON_SCALAR: JSONSchema7 = { anyOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }, { type: "null" }] };
const JSON_VALUE: JSONSchema7 = { anyOf: [...JSON_SCALAR.anyOf!, { type: "object", additionalProperties: JSON_SCALAR }, { type: "array", items: JSON_SCALAR }] };
/** Keys that make a subschema say something about the value; a subschema with none of them (`{}`, from z.unknown()) accepts anything. */
const CONSTRAINING = ["type", "anyOf", "oneOf", "allOf", "enum", "const", "$ref", "not", "properties", "items"];

/**
 * The JSON Schema as sent to the provider (task R, R-g): no `{}` (Anthropic refuses an empty schema; it is sent as the JSON value types)
 * and no `propertyNames` (some providers refuse it; JSON keys are strings anyway). Request side only: the answer is still validated by the
 * zod schema itself, so nothing more is accepted. Returns a new object.
 */
export function providerJsonSchema(node: JSONSchema7 | boolean): JSONSchema7 | boolean {
    if (node === false) return false;
    if (node === true) return JSON_VALUE;
    const out: Record<string, unknown> = { ...node };
    delete out.propertyNames;
    if (!CONSTRAINING.some((k) => k in out)) Object.assign(out, JSON_VALUE);
    const each = (v: unknown) => (Array.isArray(v) ? v.map((x) => providerJsonSchema(x)) : providerJsonSchema(v as JSONSchema7 | boolean));
    const map = (v: unknown) => Object.fromEntries(Object.entries(v as Record<string, JSONSchema7>).map(([k, x]) => [k, providerJsonSchema(x)]));
    for (const k of ["items", "anyOf", "oneOf", "allOf", "not"]) if (out[k] !== undefined && out[k] !== JSON_VALUE.anyOf) out[k] = each(out[k]);
    if (out.additionalProperties !== undefined && typeof out.additionalProperties === "object") out.additionalProperties = providerJsonSchema(out.additionalProperties as JSONSchema7);
    for (const k of ["properties", "definitions", "$defs"]) if (out[k]) out[k] = map(out[k]);
    return out as JSONSchema7;
}

/** The schema handed to the SDK: the zod schema's own JSON Schema made provider-safe (`providerJsonSchema`), validated by the zod schema. */
export function requestSchema(schema: z.ZodTypeAny) {
    const own = zodSchema(schema);
    return jsonSchema(async () => providerJsonSchema(await own.jsonSchema) as JSONSchema7, { validate: own.validate });
}

/** The text of an unusable structured answer and whether it was cut off (the output limit, or JSON that never closes). */
function badAnswer(err: unknown): { text?: string; finish?: string; cutOff: boolean } {
    if (!NoObjectGeneratedError.isInstance(err)) return { cutOff: false };
    const f = err.finishReason as unknown;
    const finish = typeof f === "string" ? f : (f as { unified?: string } | undefined)?.unified;
    // A model asked to answer through the JSON tool may write the JSON as plain text instead; the SDK then drops that text (Anthropic's
    // JSON-tool mode), so it is read from the answer's own body (Anthropic's message shape) and judged by the same schema.
    const content = (err.response as { body?: { content?: unknown } } | undefined)?.body?.content;
    const text =
        err.text ||
        (Array.isArray(content)
            ? content
                  .filter((c): c is { type: "text"; text: string } => c?.type === "text" && typeof c.text === "string")
                  .map((c) => c.text)
                  .join("\n")
            : undefined) ||
        undefined;
    return { text, finish, cutOff: finish === "length" || (!!text && candidates(text).some((c) => c.truncated)) };
}

/** What was wrong with an unusable structured answer, in one short line for the re-ask. */
export function describeBadOutput(err: unknown): string {
    const e = err as { cause?: { issues?: Array<{ path?: unknown[]; message?: string }>; message?: string; cause?: { issues?: Array<{ path?: unknown[]; message?: string }> } }; message?: string };
    const issues = e?.cause?.issues ?? e?.cause?.cause?.issues;
    if (Array.isArray(issues) && issues.length) {
        return scrubDetail(
            issues
                .slice(0, 3)
                .map((i) => `${(i.path ?? []).join(".") || "answer"}: ${i.message ?? "invalid"}`)
                .join("; "),
            300,
        );
    }
    const msg = e?.cause?.message ?? e?.message ?? "";
    return scrubDetail(/json/i.test(msg) ? "it was not valid JSON" : msg || "it did not match the requested format", 300);
}

const isBadOutput = (err: unknown): boolean => classifyLlmError(err).cls === "bad_output";

/**
 * The prompt as one user message: a shared prefix of it (see `LlmClient.object`'s `cachePrefix`) becomes a text part of its own, tagged
 * for the prompt cache (prompt-cache.ts marks it while caching is on), followed by the rest. Without a usable prefix, the plain prompt.
 */
export function promptWithPrefix(prompt: string, cachePrefix: string | undefined): { prompt: string } | { messages: ModelMessage[] } {
    if (!cachePrefix || cachePrefix.length >= prompt.length || !prompt.startsWith(cachePrefix)) return { prompt };
    return {
        messages: [
            {
                role: "user",
                content: [
                    { type: "text", text: cachePrefix, providerOptions: SHARED_PREFIX_TAG },
                    { type: "text", text: prompt.slice(cachePrefix.length) },
                ],
            },
        ],
    };
}

/** The provider options of one call: the usual ones, its prompt-cache key and the low-effort tag, both under the `aitp` key no provider reads. */
export function callOptions(o: { cacheKeyHint?: string; lowEffort?: boolean }) {
    const aitp = { ...(o.cacheKeyHint ? cacheKeyTag(o.cacheKeyHint).aitp : {}), ...(o.lowEffort ? LOW_EFFORT_TAG.aitp : {}) };
    return Object.keys(aitp).length ? { ...PROVIDER_OPTIONS, aitp } : PROVIDER_OPTIONS;
}

const isShort = (maxOutputTokens: number | undefined) => maxOutputTokens !== undefined && maxOutputTokens <= SHORT_ANSWER_TOKENS;
// An answer that was unusable or declined says nothing about the setting, even when its words (a field named "temperature") do.
const refusedTemperature = (err: unknown) => !(isLlmCallError(err) && (err.cls === "bad_output" || err.cls === "refused")) && /temperature/i.test(err instanceof Error ? err.message : String(err));

/** What `structured()` reads of one generateText answer. */
type StructuredAnswer = { output: unknown; text: string; finishReason: FinishReason; usage: LanguageModelUsage; response: LanguageModelResponseMetadata };

/** The client around an already-built model (also how tests wrap a scripted model double). */
export function llmClientFromModel(model: LanguageModel, modelName: string): LlmClient {
    const usage: Usage = { inputTokens: 0, outputTokens: 0 };
    // Cache reads and writes are counted next to the totals (prompt-cache.ts).
    const track = (u: { inputTokens?: number; outputTokens?: number } | undefined) => addUsage(usage, u);
    // A resilient model retries, falls back and classifies on its own: no second layer of retries around it.
    const resilient = isResilientModel(model);
    const retry = <T>(fn: () => Promise<T>) => (resilient ? fn() : withRetry(fn));
    const maxRetries = resilient ? 0 : LLM_MAX_RETRIES;
    let sink: ((e: EngineEvent) => void) | undefined;
    // Set once the model refused a temperature: later calls leave it out instead of being refused first each time.
    let noTemperature = false;
    /** One call with `temperature` where it is given and the model takes it; a refusal of it is asked again without. */
    async function withTemperature<T>(temperature: number | undefined, call: (t: number | undefined) => Promise<T>): Promise<T> {
        if (temperature === undefined || noTemperature) return call(undefined);
        try {
            return await call(temperature);
        } catch (err) {
            // Some newer models refuse a temperature setting: "where possible" means one retry without it.
            if (!refusedTemperature(err)) throw err;
            noTemperature = true;
            return call(undefined);
        }
    }

    /**
     * Structured output, made robust (task R): an answer that is not valid JSON or does not match the schema is first read with
     * json-tolerance.ts (wrapping removed; with `items`, a cut-off list closed and bad items dropped), and used only when the same schema
     * passes. Otherwise it is asked for once more, with what was wrong (shorter, when it was cut off); a second unusable answer fails
     * plainly. The tokens of the unusable answer are counted too.
     */
    async function structured(schema: z.ZodTypeAny, items: StructuredItems | undefined, purpose: LlmPurpose | undefined, call: (note?: string) => Promise<StructuredAnswer>): Promise<unknown> {
        const once = async (note?: string): Promise<unknown> => {
            const res = await call(note);
            // An answer that ended before any text (its limit spent thinking) has no output, and the SDK says only that: it is read as the
            // cut-off answer it is, so the re-ask and the job's log say it was cut off (its tokens are counted with it, in `usable`).
            if (!res.text && res.finishReason === "length") throw new NoObjectGeneratedError({ message: "No object generated: the answer was cut off before any text.", text: "", response: res.response, usage: res.usage, finishReason: res.finishReason });
            track(res.usage);
            if (res.output === undefined || res.output === null) throw new LlmCallError({ cls: "bad_output", detail: "the answer was empty" }, { modelName });
            return res.output;
        };
        /** The tolerated value of an unusable answer, counted and told to the job (R-f); undefined when nothing of it can be used. */
        const usable = (err: unknown, last: boolean): { value: unknown } | undefined => {
            track((err as { usage?: { inputTokens?: number; outputTokens?: number } }).usage);
            const { text, finish } = badAnswer(err);
            let t = text ? tolerate(text, schema, items?.key) : undefined;
            // Every item refused (one mistake made in each, a wrong field or value): the re-ask names it, so only the last answer may be kept empty.
            const kept = t && items ? (t.value as Record<string, unknown>)[items.key] : undefined;
            if (!last && t?.kind === "partial" && Array.isArray(kept) && kept.length === 0) t = undefined;
            const outcome = t ? t.kind : last ? "failed" : "reasked";
            // What the answer was, so a failure's cause can be told later: how it ended, how long it was, and its start with secrets masked.
            sink?.({
                stage: "orchestration",
                kind: "ai_answer_unusable",
                level: t ? "info" : "warn",
                message: `An AI answer${purpose ? ` (${purpose})` : ""} was not in the requested form: ${t ? `${t.kind}${t.dropped ? `, ${t.dropped} item(s) dropped` : ""}` : last ? "it failed after the re-ask" : "it is asked again"}.`,
                data: { purpose: purpose ?? "other", outcome, finishReason: finish ?? "unknown", length: text?.length ?? 0, head: text ? scrubDetail(redactText(text.slice(0, 4000)), 200) : "", ...(t?.dropped ? { itemsDropped: t.dropped } : {}) },
            });
            if (!t) return undefined;
            countStructured(usage, t.kind);
            if (t.dropped) {
                countStructured(usage, "itemsDropped", t.dropped);
                items?.onDropped?.(t.dropped);
            }
            return { value: t.value };
        };
        try {
            return await once();
        } catch (err) {
            if (!isBadOutput(err)) throw err;
            const fixed = usable(err, false);
            if (fixed) return fixed.value;
            usage.repairs = (usage.repairs ?? 0) + 1;
            const cutOff = badAnswer(err).cutOff;
            const problem = cutOff ? "it was cut off before the end (too long)" : describeBadOutput(err);
            try {
                // Fewer items only for a list whose caller can do with fewer: anything else would lose the rest silently.
                return await once(repairNote(problem, cutOff && !!items && !items.allNeeded));
            } catch (err2) {
                if (!isBadOutput(err2)) throw err2;
                const fixed2 = usable(err2, true);
                if (fixed2) return fixed2.value;
                countStructured(usage, "failed");
                throw new LlmCallError({ cls: "bad_output", detail: describeBadOutput(err2) }, { modelName, cause: err2 });
            }
        }
    }

    const client: LlmClient = {
        modelName,
        model,
        usage,
        async object({ system, prompt, cachePrefix, schema, maxOutputTokens, items, purpose, cacheKeyHint }) {
            const providerOptions = callOptions({ cacheKeyHint, lowEffort: isShort(maxOutputTokens) });
            const output = await withTemperature(purpose && STEADY_PURPOSES.has(purpose) ? 0 : undefined, (temperature) =>
                structured(schema, items, purpose, (note) =>
                    retry(() =>
                        generateText({
                            model,
                            system,
                            ...promptWithPrefix(note ? `${prompt}\n\n${note}` : prompt, cachePrefix),
                            maxOutputTokens,
                            ...(temperature !== undefined ? { temperature } : {}),
                            providerOptions,
                            maxRetries,
                            output: Output.object({ schema: requestSchema(schema) }),
                        }),
                    ),
                ),
            );
            return output as z.infer<typeof schema>;
        },
        async text({ system, prompt, maxOutputTokens, effort, cutOffFails, cacheKeyHint }) {
            const providerOptions = callOptions({ cacheKeyHint, lowEffort: effort === "low" || isShort(maxOutputTokens) });
            const res = await retry(() => generateText({ model, system, prompt, maxOutputTokens, providerOptions, maxRetries }));
            track(res.usage);
            // A filtered answer is not an empty answer: say so instead of handing on "".
            if (res.finishReason === "content-filter" && !res.text) throw new LlmCallError({ cls: "refused" }, { modelName });
            if (cutOffFails && res.finishReason === "length") throw new LlmCallError({ cls: "bad_output", detail: CUT_OFF_DETAIL }, { modelName, partial: res.text });
            return res.text;
        },
        async imageObject({ system, prompt, images, schema, temperature, maxOutputTokens, purpose, cacheKeyHint }) {
            const messages = (note?: string) => [
                {
                    role: "user" as const,
                    content: [
                        { type: "text" as const, text: prompt },
                        ...images.map((i) => ({ type: "image" as const, image: i.data, mediaType: i.mediaType })),
                        ...(note ? [{ type: "text" as const, text: note }] : []),
                    ],
                },
            ];
            const providerOptions = callOptions({ cacheKeyHint, lowEffort: isShort(maxOutputTokens) });
            const output = await withTemperature(temperature, (t) =>
                structured(schema, undefined, purpose ?? "vision", (note) =>
                    retry(() =>
                        generateText({
                            model,
                            system,
                            messages: messages(note),
                            maxOutputTokens,
                            ...(t !== undefined ? { temperature: t } : {}),
                            providerOptions,
                            maxRetries,
                            output: Output.object({ schema: requestSchema(schema) }),
                        }),
                    ),
                ),
            );
            return output as z.infer<typeof schema>;
        },
    };
    if (resilient)
        client.setEventSink = (fn) => {
            sink = fn;
            model.setEventSink(fn);
        };
    return client;
}

/** Retry transient failures (rate limits, 5xx, network) with exponential backoff. */
export async function withRetry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
    let lastErr: unknown;
    for (let i = 0; i < attempts; i++) {
        try {
            return await fn();
        } catch (err) {
            lastErr = err;
            const msg = err instanceof Error ? err.message : String(err);
            const transient = /429|rate.?limit|overload|timeout|ECONN|ETIMEDOUT|5\d\d|fetch failed/i.test(msg);
            if (!transient || i === attempts - 1) throw err;
            await new Promise((r) => setTimeout(r, 1000 * 2 ** i));
        }
    }
    throw lastErr;
}
