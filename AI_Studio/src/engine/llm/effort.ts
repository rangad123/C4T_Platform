/**
 * Little thinking for short answers (provider.ts `text({ effort: "low" })`, used by Bug Triage, and every call whose answer limit is at most
 * SHORT_ANSWER_TOKENS): a thinking model asked to classify a bug report otherwise spends most of its answer limit thinking. The call is tagged; each model of a client's chain turns the tag into what
 * its provider accepts, and sends nothing where that is unknown:
 *   - OpenAI direct: `reasoningEffort: "low"`, which the SDK sends to reasoning models only.
 *   - OpenRouter (an OpenAI-compatible address on openrouter.ai), by what its public model list says of the model: one that may think or
 *     not gets `reasoning: { enabled: false }`; one that must think gets its lowest effort (models that must think refuse "none"); one the
 *     list does not know, or does not think, gets nothing. A fixed effort would turn thinking on for models that are off by default.
 *   - Anthropic's Messages API: `output_config.effort: "low"`, only for models known to take it: Claude from 5 on, and MiniMax's M3,
 *     M3.1-Flash and M2.7 (measured on MiniMax's gateway, 2026-12-06). Claude 3 and 4 think only when asked, and the older ones refuse the
 *     field; other gateways speaking the API (Kimi, GLM, DeepSeek) may refuse it too. `thinking: { type: "disabled" }` is not sent: models
 *     that must think (MiniMax-M3.1-Flash, Claude Opus 5.5) refuse it.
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

/** What one model is sent for a low-effort call, by provider (see the file comment); undefined = nothing. */
export function lowEffortOptions(provider: LlmProviderId, modelName: string, baseURL: string | undefined): ProviderOptions | undefined {
    switch (provider) {
        case "openai":
            return { openai: { reasoningEffort: "low" } };
        case "openai-compatible":
            // The SDK sends it as `reasoning_effort`: only a marker here, openRouterReasoningFetch sends what the model takes.
            return isOpenRouter(baseURL) ? { openai: { reasoningEffort: "low" } } : undefined;
        case "anthropic":
            return /^minimax-m(?:3|2\.7)/i.test(modelName) || (/^claude-/i.test(modelName) && !/claude-(?:[a-z]+-)?[34](?![0-9])/i.test(modelName)) ? { anthropic: { effort: "low" } } : undefined;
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
