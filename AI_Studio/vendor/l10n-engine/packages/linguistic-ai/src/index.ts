// LLM provider client: OpenAI-compatible (OpenRouter) and Anthropic over plain fetch, no SDK.
// Rules (docs/phase2/CONTRACTS.md): no default model, no silent model switching, budgets checked
// before every request, output validated without coercion, the API key never leaves the headers.
import { createDailyLedger, type DailyLedger } from './ledger.ts';

export { createDailyLedger, DEFAULT_LEDGER_PATH, type DailyLedger } from './ledger.ts';

export interface LlmConfig {
  provider: 'openai-compatible' | 'anthropic'; baseUrl: string; model: string; apiKey: string;
  dailyRequestCap: number; perRunRequestCap: number; maxRetries: number; timeoutMs: number;
  pricePerMTokIn: number; pricePerMTokOut: number;
}
export interface Usage { requests: number; inputTokens: number; outputTokens: number; costUsd: number; }
export interface CompleteRequest<T> {
  system: string; user: string; schemaName: string; jsonSchema: object;
  validate: (x: unknown) => x is T; promptVersion: string; maxOutputTokens?: number;
  /** OpenRouter `reasoning` (openai-compatible only): reasoning tokens count against maxOutputTokens. */
  reasoning?: { effort?: 'minimal' | 'low' | 'medium' | 'high'; exclude?: boolean };
  /** The caller gave up: abort the request in flight and start no new attempt, so no more of the cap is used. */
  signal?: AbortSignal;
}
export interface CallRecord {
  at: string; provider: LlmConfig['provider']; model: string; promptVersion: string; schemaName: string;
  usage: Usage; costUsd: number; ok: boolean; error?: string;
}
export interface LlmClient {
  complete<T>(req: CompleteRequest<T>): Promise<{ value: T; usage: Usage; model: string }>;
  usage(): Usage;
  calls(): CallRecord[];
}

export type LlmErrorCode = 'budget' | 'aborted' | 'http' | 'timeout' | 'network' | 'bad-response' | 'model-mismatch' | 'invalid-json' | 'schema';
export class LlmError extends Error {
  readonly code: LlmErrorCode; readonly status?: number;
  constructor(code: LlmErrorCode, message: string, status?: number) {
    super(message); this.name = 'LlmError'; this.code = code; this.status = status;
  }
}

/** null when provider, model or key is missing (callers then run deterministic-only). Throws on invalid values. */
export function loadLlmConfig(env: Record<string, string | undefined> = process.env): LlmConfig | null {
  const provider = env.LLM_PROVIDER, model = env.LLM_MODEL;
  if (!provider || !model) return null;
  if (provider !== 'openai-compatible' && provider !== 'anthropic') throw new Error(`LLM_PROVIDER must be "openai-compatible" or "anthropic", got "${provider}"`);
  // A provider-named key goes only with its own endpoint: OPENROUTER_API_KEY only to openrouter.ai, MINIMAX_API_KEY only to
  // MINIMAX_BASE_URL (T23, R3: MiniMax is configured as MINIMAX_BASE_URL + MINIMAX_API_KEY). LLM_API_KEY goes anywhere.
  const own = provider === 'anthropic' ? { url: 'https://api.anthropic.com/v1', key: env.ANTHROPIC_API_KEY }
    : env.LLM_BASE_URL ? { url: env.LLM_BASE_URL, key: /^https:\/\/openrouter\.ai\//.test(env.LLM_BASE_URL) ? env.OPENROUTER_API_KEY : undefined }
    : { url: env.MINIMAX_BASE_URL, key: env.MINIMAX_API_KEY };
  const baseUrl = env.LLM_BASE_URL || own.url, apiKey = env.LLM_API_KEY || own.key;
  if (!apiKey || !baseUrl) return null;
  const num = (name: string, fallback?: number, int = true): number => {
    const raw = env[name];
    if (raw === undefined || raw === '') {
      if (fallback === undefined) throw new Error(`${name} is required when LLM_PROVIDER is set`);
      return fallback;
    }
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0 || (int && !Number.isInteger(n))) throw new Error(`${name} must be a ${int ? 'non-negative integer' : 'non-negative number'}`);
    return n;
  };
  // A ':free' OpenRouter model costs 0; any other model must state its price so cost is never silently 0.
  const free = model.endsWith(':free') ? 0 : undefined;
  return {
    provider, baseUrl: baseUrl.replace(/\/+$/, ''), model, apiKey,
    dailyRequestCap: num('LLM_DAILY_REQUEST_CAP'), perRunRequestCap: num('LLM_RUN_REQUEST_CAP', 20),
    maxRetries: num('LLM_MAX_RETRIES', 2), timeoutMs: num('LLM_TIMEOUT_MS', 60_000),
    pricePerMTokIn: num('LLM_PRICE_IN', free, false), pricePerMTokOut: num('LLM_PRICE_OUT', free, false),
  };
}

interface Parsed { model: unknown; content: unknown; inputTokens: number; outputTokens: number; }
const adapters = {
  'openai-compatible': {
    path: '/chat/completions',
    headers: (key: string) => ({ authorization: `Bearer ${key}` }),
    body: (model: string, r: CompleteRequest<unknown>) => ({
      model, max_tokens: r.maxOutputTokens ?? 1024,
      messages: [{ role: 'system', content: r.system }, { role: 'user', content: r.user }],
      response_format: { type: 'json_schema', json_schema: { name: r.schemaName, strict: true, schema: r.jsonSchema } },
      // shortcut: `reasoning` is OpenRouter's field; a plain OpenAI endpoint may reject it, gate on baseUrl if one is ever used.
      ...(r.reasoning && { reasoning: r.reasoning }),
    }),
    parse: (b: any): Parsed => ({
      // MiniMax M2.x puts its reasoning inline as a leading <think>…</think>; only the text after it is the answer (T23).
      model: b?.model, content: (c => (typeof c === 'string' ? c.replace(/^\s*<think>[\s\S]*?<\/think>\s*/, '') : c))(b?.choices?.[0]?.message?.content),
      inputTokens: b?.usage?.prompt_tokens ?? 0, outputTokens: b?.usage?.completion_tokens ?? 0,
    }),
  },
  anthropic: {
    path: '/messages',
    headers: (key: string) => ({ 'x-api-key': key, 'anthropic-version': '2026-10-21' }),
    // Structured outputs via output_config.format: forced tool_choice returns 400 on current Claude models.
    body: (model: string, r: CompleteRequest<unknown>) => ({
      model, max_tokens: r.maxOutputTokens ?? 1024, system: r.system,
      messages: [{ role: 'user', content: r.user }],
      output_config: { format: { type: 'json_schema', schema: r.jsonSchema } },
    }),
    parse: (b: any): Parsed => ({
      model: b?.model,
      // refusal / max_tokens leave no complete JSON text, which then fails as invalid-json or bad-response
      content: Array.isArray(b?.content) ? b.content.find((c: any) => c?.type === 'text')?.text : undefined,
      inputTokens: b?.usage?.input_tokens ?? 0, outputTokens: b?.usage?.output_tokens ?? 0,
    }),
  },
};

export function createLlmClient(cfg: LlmConfig, opts: { fetch?: typeof fetch; ledger?: DailyLedger } = {}): LlmClient {
  const doFetch = opts.fetch ?? fetch, ledger = opts.ledger ?? createDailyLedger();
  const adapter = adapters[cfg.provider];
  const total: Usage = { requests: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
  const records: CallRecord[] = [];
  const fail = (code: LlmErrorCode, msg: string, status?: number) => new LlmError(code, msg.replaceAll(cfg.apiKey, '[redacted]'), status);

  async function complete<T>(req: CompleteRequest<T>) {
    const call: Usage = { requests: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
    const rec: CallRecord = { at: new Date().toISOString(), provider: cfg.provider, model: cfg.model, promptVersion: req.promptVersion, schemaName: req.schemaName, usage: call, costUsd: 0, ok: false };
    const body = JSON.stringify(adapter.body(cfg.model, req));
    try {
      for (let attempt = 0; ; attempt++) {
        if (req.signal?.aborted) throw fail('aborted', 'request abandoned by the caller');
        if (total.requests >= cfg.perRunRequestCap) throw fail('budget', `per-run request cap reached (${cfg.perRunRequestCap})`);
        if (ledger.count(cfg.model) >= cfg.dailyRequestCap) throw fail('budget', `daily request cap reached for ${cfg.model} (${cfg.dailyRequestCap})`);
        ledger.add(cfg.model); call.requests++; total.requests++;
        let res: Response, text: string;
        try {
          res = await doFetch(cfg.baseUrl + adapter.path, {
            method: 'POST', body, signal: req.signal ? AbortSignal.any([AbortSignal.timeout(cfg.timeoutMs), req.signal]) : AbortSignal.timeout(cfg.timeoutMs),
            headers: { 'content-type': 'application/json', ...adapter.headers(cfg.apiKey) },
          });
          text = await res.text();
        } catch (e) {
          if (req.signal?.aborted) throw fail('aborted', 'request abandoned by the caller');
          if ((e as Error)?.name === 'TimeoutError') throw fail('timeout', `no response within ${cfg.timeoutMs} ms`);
          throw fail('network', `request failed: ${(e as Error)?.message ?? e}`);
        }
        if ((res.status === 429 || res.status >= 500) && attempt < cfg.maxRetries) {
          const after = Number(res.headers.get('retry-after'));
          await new Promise((r) => setTimeout(r, Number.isFinite(after) && after >= 0 ? Math.min(after * 1000, 60_000) : 1000 * 2 ** attempt));
          continue;
        }
        if (!res.ok) throw fail('http', `HTTP ${res.status}: ${text.slice(0, 300)}`, res.status);
        let parsed: Parsed;
        try { parsed = adapter.parse(JSON.parse(text)); } catch { throw fail('bad-response', 'provider response is not JSON'); }
        const cost = (parsed.inputTokens * cfg.pricePerMTokIn + parsed.outputTokens * cfg.pricePerMTokOut) / 1e6;
        for (const u of [call, total]) { u.inputTokens += parsed.inputTokens; u.outputTokens += parsed.outputTokens; u.costUsd += cost; }
        if (parsed.model !== cfg.model) throw fail('model-mismatch', `provider answered with model "${String(parsed.model)}", configured "${cfg.model}"`);
        if (typeof parsed.content !== 'string') throw fail('bad-response', 'response has no text content');
        let value: unknown;
        try { value = JSON.parse(parsed.content); } catch { throw fail('invalid-json', `model output is not JSON: ${parsed.content.slice(0, 200)}`); }
        if (!req.validate(value)) throw fail('schema', `model output does not match schema "${req.schemaName}": ${parsed.content.slice(0, 200)}`);
        rec.ok = true;
        return { value, usage: { ...call }, model: parsed.model };
      }
    } catch (e) {
      // fetch failures are already wrapped above; anything else (ledger I/O, a throwing validate) passes through
      rec.error = e instanceof LlmError ? `${e.code}: ${e.message}` : String((e as Error)?.message ?? e).replaceAll(cfg.apiKey, '[redacted]');
      throw e;
    } finally {
      rec.costUsd = call.costUsd;
      records.push(rec);
    }
  }

  return { complete, usage: () => ({ ...total }), calls: () => records.map((r) => ({ ...r, usage: { ...r.usage } })) };
}
export { REVIEW_BATCH, REVIEW_DETECTOR, REVIEW_PROMPT_VERSION, pairsFrom, redactSecrets, reviewTranslations, type ReviewPair, type ReviewResult } from './review.ts';
