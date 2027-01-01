/**
 * Little thinking for short answers (provider.ts `text({ effort: "low" })`, used by Bug Triage, and every call whose answer limit is at most
 * SHORT_ANSWER_TOKENS): a thinking model asked to classify a bug report otherwise spends most of its answer limit thinking. The call is tagged; each model of a client's chain turns the tag into what
 * its provider accepts, and sends nothing where that is unknown:
 *   - OpenAI direct: `reasoningEffort: "low"`, which the SDK sends to reasoning models only.
 *   - OpenRouter (an OpenAI-compatible address on openrouter.ai), by what its public model list says of the model: one that may think or
 *     not gets `reasoning: { enabled: false }`; one that must think gets its lowest effort (models that must think refuse "none"); one the
 *     list does not know, or does not think, gets nothing. A fixed effort would turn thinking on for models that are off by default.
 *   - Anthropic's Messages API: `output_config.effort: "low"`, only for Claude from 5 on. Claude 3 and 4 think only when asked, and the older
 *     ones refuse the field; other gateways speaking the API (Kimi, GLM, DeepSeek) may refuse it too. MiniMax takes it but answered worse
 *     with it (owner's benchmark, c4t-scratch/minimax/effort-bench, 2026-12-11), so it gets nothing. `thinking: { type: "disabled" }` is not
 *     sent: models that must think (MiniMax-M3.1-Flash, Claude Opus 5.5) refuse it.
 *   - Other OpenAI-compatible addresses and Google: nothing (an unknown field could be refused).
 */
import { wrapLanguageModel, type LanguageModelMiddleware } from "ai";
import type { LlmProviderId } from "./provider.js";
import type { ModelV3 } from "./resilience.js";

type ProviderOptions = NonNullable<Parameters<ModelV3["doGenerate"]>[0]["providerOptions"]>;

/** The provider options of a call that needs little thinking. No provider reads this key; `withLowEffort` turns it into theirs. */
export const LOW_EFFORT_TAG = { aitp: { lowEffort: true } } as const;

const isOpenRouter = (baseURL: string | undefined): boolean => {
    try {
        return /(^|\.)openrouter\.ai$/i.test(new URL(baseURL ?? "").hostname);
    } catch {
        return false;
    }
};

/** Claude 3 and 4, which think only when asked; Claude from 5 on thinks without being asked (Opus 5.5 cannot be stopped). */
const isClaudeBefore5 = (modelName: string) => /^claude-(?:[a-z]+-)?[34](?![0-9])/i.test(modelName);

/** What one model is sent for a low-effort call, by provider (see the file comment); undefined = nothing. */
export function lowEffortOptions(provider: LlmProviderId, modelName: string, baseURL: string | undefined): ProviderOptions | undefined {
    switch (provider) {
        case "openai":
            return { openai: { reasoningEffort: "low" } };
        case "openai-compatible":
            // The SDK sends it as `reasoning_effort`: only a marker here, openRouterReasoningFetch sends what the model takes.
            return isOpenRouter(baseURL) ? { openai: { reasoningEffort: "low" } } : undefined;
        case "anthropic":
            return /^claude-/i.test(modelName) && !isClaudeBefore5(modelName) ? { anthropic: { effort: "low" } } : undefined;
        case "google":
            // shortcut: Gemini's thinkingConfig differs per model generation (budget vs level, 2.5 Pro cannot turn it off); add when triage runs on Gemini.
            return undefined;
    }
}

/** The model, turning a low-effort tag (`LOW_EFFORT_TAG`) into its provider's options; calls without the tag go out as before. */
export function withLowEffort<M>(model: M, provider: LlmProviderId, modelName: string, baseURL: string | undefined): M {
    const add = lowEffortOptions(provider, modelName, baseURL);
    const m = model as unknown as ModelV3;
    if (!add || typeof m !== "object" || m?.specificationVersion !== "v3") return model;
    const middleware: LanguageModelMiddleware = {
        specificationVersion: "v3",
        transformParams: async ({ params }) => {
            const po = params.providerOptions;
            if ((po as { aitp?: { lowEffort?: unknown } } | undefined)?.aitp?.lowEffort !== true) return params;
            const merged: ProviderOptions = { ...po };
            for (const [k, v] of Object.entries(add)) merged[k] = { ...po?.[k], ...v };
            return { ...params, providerOptions: merged };
        },
    };
    return wrapLanguageModel({ model: m, middleware }) as unknown as M;
}

/**
 * Tokens added to a call's answer limit for a model on Anthropic's Messages API that thinks without being asked, which counts the
 * thinking in that limit: a gateway model (MiniMax thought 1,000-9,700 tokens a call on the bench, so a 600-token review or an 8,000-token
 * rules answer was cut off) and Claude from 5 on (Haiku 5.5 at low effort can use up a 200-token defect verdict thinking). OpenAI's
 * reasoning models (its `max_output_tokens` counts the reasoning) and Gemini from 2.5 on (its thinking counts in `maxOutputTokens`, and a
 * small limit comes back empty with MAX_TOKENS) need it the same way; both are the providers' default models.
 * A limit stays what the answer itself may use; the provider bills only the tokens used. Claude 3 and 4, OpenAI's other models, older
 * Gemini models and OpenAI-compatible endpoints are sent their limits unchanged.
 */
export const THINKING_ROOM_TOKENS = 12_000;
/** The highest answer limit the room may raise a call to (a model refuses a limit above its own). */
const ROOM_CEILING = 64_000;

/** OpenAI's reasoning models, by the SDK's own rule: the o-series, and GPT from 5 on except the chat models (gpt-5-chat-latest). */
const isOpenAiReasoning = (m: string) => /^o\d+(?:-|$)/i.test(m) || (/^gpt-([5-9]|\d{2,})(?![0-9])/i.test(m) && !/^gpt-\d+-chat/i.test(m));
/** Gemini from 2.5 on, which thinks by default. */
const isGeminiThinking = (m: string) => /^(?:models\/)?gemini-(?:2\.5|[3-9])/i.test(m);

export function thinkingRoom(provider: string, modelName: string): number {
    if (provider === "anthropic") return isClaudeBefore5(modelName) ? 0 : THINKING_ROOM_TOKENS;
    if (provider === "openai") return isOpenAiReasoning(modelName) ? THINKING_ROOM_TOKENS : 0;
    if (provider === "google") return isGeminiThinking(modelName) ? THINKING_ROOM_TOKENS : 0;
    return 0;
}

/** The limit a call with answer limit `limit` is sent with (thinkingRoom). */
export const withRoom = (limit: number, room: number) => (room ? Math.max(limit, Math.min(limit + room, ROOM_CEILING)) : limit);

/** The model, with its thinking room (thinkingRoom) added to every call that sets an answer limit. */
export function withThinkingRoom<M>(model: M, provider: LlmProviderId, modelName: string): M {
    const room = thinkingRoom(provider, modelName);
    const m = model as unknown as ModelV3;
    if (!room || typeof m !== "object" || m?.specificationVersion !== "v3") return model;
    const middleware: LanguageModelMiddleware = {
        specificationVersion: "v3",
        transformParams: async ({ params }) => (params.maxOutputTokens === undefined ? params : { ...params, maxOutputTokens: withRoom(params.maxOutputTokens, room) }),
    };
    return wrapLanguageModel({ model: m, middleware }) as unknown as M;
}

type OpenRouterReasoning = { mandatory?: boolean; supported_efforts?: string[] } | null;
const EFFORTS_LOW_FIRST = ["minimal", "low", "medium", "high", "xhigh", "max"];
const CATALOGUE_MS = 60 * 60_000;
/** The longest a call waits for the model list; past it the call goes out without a reasoning setting. */
const LIST_WAIT_MS = 5_000;
/** OpenRouter's public model list (no key needed), per address, read at most hourly: model id to its `reasoning` facts. */
const catalogues = new Map<string, { at: number; models: Promise<Map<string, OpenRouterReasoning>> }>();

function reasoningFacts(baseURL: string, model: string, inner: typeof fetch): Promise<OpenRouterReasoning | undefined> {
    const url = `${baseURL.replace(/\/+$/, "")}/models`;
    let c = catalogues.get(url);
    if (!c || Date.now() - c.at > CATALOGUE_MS) {
        const models = inner(url, { signal: AbortSignal.timeout(LIST_WAIT_MS) })
            .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`status ${r.status}`))))
            .then((j: { data?: { id?: unknown; reasoning?: OpenRouterReasoning }[] }) => new Map((j.data ?? []).map((m) => [String(m.id), m.reasoning ?? null])));
        // A failed read is not kept: the next call reads again.
        models.catch(() => catalogues.delete(url));
        catalogues.set(url, (c = { at: Date.now(), models }));
    }
    return c.models.then((m) => m.get(model)).catch(() => undefined);
}

/** What OpenRouter is sent for one model (see the file comment); undefined = nothing. */
export function openRouterReasoning(facts: OpenRouterReasoning | undefined): Record<string, unknown> | undefined {
    if (!facts) return undefined;
    if (!facts.mandatory) return { enabled: false };
    const effort = EFFORTS_LOW_FIRST.find((e) => !facts.supported_efforts || facts.supported_efforts.includes(e));
    return effort ? { effort } : undefined;
}

/** OpenRouter: a Chat Completions body's `reasoning_effort` marker (from `lowEffortOptions`) becomes the model's own `reasoning` setting. Other requests go out as they were. */
export function openRouterReasoningFetch(baseURL: string | undefined, inner: typeof fetch = globalThis.fetch): typeof fetch {
    if (!baseURL || !isOpenRouter(baseURL)) return inner;
    return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        if (!init || typeof init.body !== "string" || !init.body.includes('"reasoning_effort"')) return inner(input, init);
        let body: Record<string, unknown>;
        try {
            body = JSON.parse(init.body);
        } catch {
            return inner(input, init);
        }
        const { reasoning_effort: _marker, ...rest } = body;
        // The call's own signal (stop, time limit) ends the wait too; `inner` then fails the call with it.
        const stopped = new Promise<undefined>((r) => (init.signal?.aborted ? r(undefined) : init.signal?.addEventListener("abort", () => r(undefined), { once: true })));
        const reasoning = openRouterReasoning(await Promise.race([reasoningFacts(baseURL, String(body.model), inner), stopped]));
        return inner(input, { ...init, body: JSON.stringify(reasoning ? { ...rest, reasoning } : rest) });
    }) as typeof fetch;
}
