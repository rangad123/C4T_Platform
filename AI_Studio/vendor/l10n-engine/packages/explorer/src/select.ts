// Next-action selection: deterministic heuristic first, optional AI tie-breaker. Pure (the AI is injected).
import { actionKey, submitsForm, type Action } from './actions.ts';
import { normalizeUrl, routeKey, stateKey, type PageSnapshot, type UiElement } from './state.ts';

export interface HistoryEntry {
  stateKey: string; action: Action;
  /** State/URL/locale observed after the action. */
  resultStateKey: string; resultUrl: string; resultLocale: string;
  /** 'gain' allocation only: queryClassKey of the state the action ran on. */
  classKey?: string;
  /** Phase 4 T23: what made the pick (unset for workflow and probe steps, which nextAction did not choose). */
  pick?: PickSource;
}

export interface SelectContext {
  state: PageSnapshot; history: HistoryEntry[];
  /** MUST already be filtered through checkPolicy; nextAction never adds actions. */
  candidates: Action[];
  visitedStates: Set<string>; locales: string[]; findingsByState: Map<string, number>;
  budgetLeft: { actions: number; ms: number };
  /** 'gain' + frontier: navigate targets that differ from a visited route only by query values (ranked like a refill). */
  queryVariantUrls?: ReadonlySet<string>;
  /** Phase 10 T49 `redirectAware`: normalized link/navigate URL -> normalized URL it last landed on. */
  landed?: ReadonlyMap<string, string>;
}

/** What the AI sees: only the tied, already-approved options. Labels are untrusted page text. */
export interface AiPrompt { url: string; locale: string; title: string; options: { action: Action; label: string }[] }
/** `signal` aborts when nextAction stops waiting (timeout), so an abandoned request is cancelled, not left running. */
export type AiPicker = (prompt: AiPrompt, signal?: AbortSignal) => Promise<{ actionIndex: number; reason: string }>;
/** T23: lexical / seeded = the heuristic order (tieBreakSeed unset / set); ai = a valid AI tie-break answer. */
export type PickSource = 'lexical' | 'seeded' | 'ai';

export interface Selection {
  action: Action; reason: string; source: 'heuristic' | 'ai'; pick: PickSource; score: number;
  /** Why the AI tie-break was not used, when it was asked. */
  aiFallback?: string;
}

/** Heuristic weights. Score <= 0 means "nothing useful": nextAction returns null. */
export const WEIGHTS = {
  untried: 10,          // never done from this state (unknown outcome may be a new state)
  repeat: -6,           // per earlier execution from this state
  exploredResult: -1,   // per action already taken from the known result state (capped at 5)
  newUrl: 8,            // link/navigation to a URL not visited yet
  newLocaleRoute: 9,    // switch to a locale this route was not seen in
  untriedField: 6,      // first fill of a field in this state
  newVariant: 2,        // another variant on an already filled field
  untriedForm: 6,       // form not submitted from this state
  menuOrTab: 5,         // untried tab/menu/disclosure/combobox (opens hidden UI)
  findingNearby: 1,     // per finding in this state (capped at 3), for in-page actions
  reload: -3, back: -2, // fallbacks: only worth it while untried
  frontier: 3,          // Phase 4 T14(a): navigate to a discovered, unvisited route x locale; below links, forms, fills, menus
  // Phase 4 'gain' allocation (opt-in): a variant on an already-filled field cannot change the state and is only seen
  // by a later submit, so it ranks below every untried click and fallback (net 4); a form filled since its last submit
  // from this state may be submitted again (fixed score), so the new values are actually exercised.
  gainVariant: -8,
  dirtySubmit: 6,
} as const;

/** Phase 4 T14(b): route x locale without query values (?q=a and ?q=b are one route; the keys still count). */
export function noveltyKey(url: string, locale: string): string {
  const r = routeKey(url, locale), i = r.indexOf('?');
  const keys = i < 0 ? '' : '?' + r.slice(i + 1).split('&').map((kv) => kv.split('=')[0]).join('&');
  return `${i < 0 ? r : r.slice(0, i)}${keys} ${locale}`;
}
/** 'gain': stateKey with query values dropped (keys kept), so /search?q=a and /search?q=b share their action history. */
const classKeys = new WeakMap<PageSnapshot, string>(); // T111: once per snapshot (nextAction and the explorer both ask)
export function queryClassKey(s: PageSnapshot): string {
  const k = classKeys.get(s);
  if (k !== undefined) return k;
  let url = s.url;
  try { const u = new URL(s.url); u.search = [...u.searchParams.keys()].map((k) => `${encodeURIComponent(k)}=`).join('&'); url = u.href; } catch { /* keep */ }
  return classKeys.set(s, stateKey({ ...s, url })).get(s)!;
}
const AI_MAX_OPTIONS = 10;
const AI_DEFAULT_TIMEOUT_MS = 10_000;
const MENU_ROLES = new Set(['tab', 'menuitem', 'menu', 'combobox', 'treeitem']);

/** Phase 4 T13 (D6): a seeded order among equal scores, for experiments only; FNV-1a of `seed key`. */
// The origin is left out of the hash: a navigate key holds an absolute URL, and a server on another port (each run)
// would otherwise reorder equal-score frontier targets (prompt 44: the cause of non-repeatable frontier paths).
const tieHash = (seed: number, key: string) => { let h = 0x811c9dc5; for (const c of `${seed} ${key.replace(/^navigate https?:\/\/[^/]+/, 'navigate ')}`) h = Math.imul(h ^ c.charCodeAt(0), 0x01000193) >>> 0; return h; };

export async function nextAction(ctx: SelectContext, opts: { ai?: AiPicker; aiTimeoutMs?: number; tieBreakSeed?: number; routeNovelty?: boolean; gain?: boolean;
  /** T108: called before scoring each candidate; it may throw to stop (the explorer's deadline). */ tick?: () => void } = {}): Promise<Selection | null> {
  if (ctx.budgetLeft.actions <= 0 || ctx.budgetLeft.ms <= 0 || !ctx.candidates.length) return null;
  const s = ctx.state;
  const here = stateKey(s);
  const cls = opts.gain ? queryClassKey(s) : undefined;
  const fromHere = ctx.history.filter((h) => (cls !== undefined && h.classKey !== undefined ? h.classKey === cls : h.stateKey === here));
  const outgoing = new Map<string, number>();
  for (const h of ctx.history) outgoing.set(h.stateKey, (outgoing.get(h.stateKey) ?? 0) + 1);
  const visitedUrls = new Set([normalizeUrl(s.url), ...ctx.history.map((h) => normalizeUrl(h.resultUrl))]);
  const seenRouteLocale = new Set([`${routeKey(s.url, s.locale)} ${s.locale}`,
    ...ctx.history.map((h) => `${routeKey(h.resultUrl, h.resultLocale)} ${h.resultLocale}`)]);
  const seenNovel = new Set([noveltyKey(s.url, s.locale), ...ctx.history.map((h) => noveltyKey(h.resultUrl, h.resultLocale))]);
  /** A link target worth the newUrl bonus: an unvisited URL, or with routeNovelty an unvisited route x locale. */
  const isNew = (url: string) => (opts.routeNovelty ? !seenNovel.has(noveltyKey(url, s.locale)) : !visitedUrls.has(url));
  const findings = Math.min(ctx.findingsByState.get(here) ?? 0, 3);
  const byId = new Map<string, UiElement>(); // T112: one pass, not a search per candidate (first id wins, as find did)
  for (const e of s.elements) if (!byId.has(e.id)) byId.set(e.id, e);
  const element = (id: string) => byId.get(id);
  const triesByKey = new Map<string, HistoryEntry[]>(); // T112: fromHere grouped once, in order
  for (const h of fromHere) { const k = actionKey(h.action); const l = triesByKey.get(k); if (l) l.push(h); else triesByKey.set(k, [h]); }
  /** gain: a field of the form was filled after the form's last submit from this state (history is in order). */
  const dirty = (formId: string) => {
    const last = (h: HistoryEntry) => h.action.kind === 'submit' ? h.action.formId === formId
      : h.action.kind === 'click' && (() => { const e = element((h.action as { elementId: string }).elementId); return !!e && e.formId === formId && submitsForm(e); })();
    const i = fromHere.findLastIndex(last);
    return i >= 0 && fromHere.slice(i + 1).some((h) => h.action.kind === 'fill' && element(h.action.elementId)?.formId === formId);
  };

  const scored = ctx.candidates.map((action) => {
    opts.tick?.();
    const key = actionKey(action);
    const tries = triesByKey.get(key) ?? [];
    const why: string[] = [];
    let score = 0;
    const add = (w: number, label: string) => { score += w; why.push(label); };
    if (!tries.length) add(WEIGHTS.untried, 'untried');
    else {
      add(WEIGHTS.repeat * tries.length, `repeated x${tries.length}`);
      const out = Math.min(outgoing.get(tries.at(-1)!.resultStateKey) ?? 0, 5);
      if (out) add(WEIGHTS.exploredResult * out, 'result state explored');
    }
    const fresh = !tries.length;
    switch (action.kind) {
      case 'navigate': // only T14(a) frontier URLs are navigate candidates
        if (!visitedUrls.has(normalizeUrl(action.url))) add(WEIGHTS.frontier, 'frontier');
        if (opts.gain && ctx.queryVariantUrls?.has(action.url)) add(WEIGHTS.gainVariant, 'query-value variant');
        break;
      case 'click': {
        const e = element(action.elementId);
        let target: string | undefined;
        try { target = e?.href !== undefined ? normalizeUrl(new URL(e.href, s.url).toString()) : undefined; } catch { /* bad href */ }
        // T49: a link followed before is as new as where it landed (a /set-lang?next=… redirect is otherwise new forever).
        if (target && isNew(ctx.landed?.get(target) ?? target)) add(WEIGHTS.newUrl, 'new URL');
        if (fresh && e && (MENU_ROLES.has(e.role) || e.tag.toLowerCase() === 'summary')) add(WEIGHTS.menuOrTab, 'menu/tab');
        break;
      }
      case 'fill': {
        const id = action.elementId;
        const filled = fromHere.some((h) => h.action.kind === 'fill' && h.action.elementId === id);
        if (!filled) add(WEIGHTS.untriedField, 'untried field');
        else if (fresh) {
          add(WEIGHTS.newVariant, 'new variant');
          if (opts.gain) add(WEIGHTS.gainVariant, 'variant of a filled field');
        }
        break;
      }
      case 'submit':
        if (fresh) add(WEIGHTS.untriedForm, 'untried form');
        else if (opts.gain && dirty(action.formId)) { score = 0; why.length = 0; add(WEIGHTS.dirtySubmit, 'resubmit with new values'); }
        break;
      case 'switch-locale':
        // gain: a query-value variant of a route already seen in that locale is not a new route there (prompt 44).
        if (!seenRouteLocale.has(`${routeKey(s.url, s.locale)} ${action.locale}`) &&
          !(opts.gain && seenNovel.has(noveltyKey(s.url, s.locale).replace(/ [^ ]+$/, ` ${action.locale}`)))) add(WEIGHTS.newLocaleRoute, 'route not seen in locale');
        break;
      case 'reload': add(WEIGHTS.reload, 'fallback'); break;
      case 'back': add(WEIGHTS.back, 'fallback'); break;
    }
    if (findings && (action.kind === 'click' || action.kind === 'fill' || action.kind === 'submit')) add(WEIGHTS.findingNearby * findings, 'findings nearby');
    return { action, key, score, why };
  });
  // Deterministic: highest score, then action key (independent of candidate order); with tieBreakSeed, a seeded order instead.
  const seed = opts.tieBreakSeed;
  const tie = seed === undefined ? (a: { key: string }, b: { key: string }) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
    : (a: { key: string }, b: { key: string }) => tieHash(seed, a.key) - tieHash(seed, b.key) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  scored.sort((a, b) => b.score - a.score || tie(a, b));
  const best = scored[0];
  if (best.score <= 0) return null;
  const heuristic: Selection = { action: best.action, reason: `heuristic ${best.score}: ${best.why.join(', ')}`, source: 'heuristic', pick: seed === undefined ? 'lexical' : 'seeded', score: best.score };

  const tied = scored.filter((x) => x.score === best.score).slice(0, AI_MAX_OPTIONS);
  if (!opts.ai || tied.length < 2) return heuristic;
  const options = tied.map((x) => ({
    action: x.action,
    label: 'elementId' in x.action ? element(x.action.elementId)?.name ?? '' : '',
  }));
  const timeoutMs = Math.min(opts.aiTimeoutMs ?? AI_DEFAULT_TIMEOUT_MS, ctx.budgetLeft.ms);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const abort = new AbortController();
  try {
    const r: unknown = await Promise.race([
      opts.ai({ url: s.url, locale: s.locale, title: s.title, options }, abort.signal),
      new Promise((_, reject) => { timer = setTimeout(() => { const e = new Error(`timeout after ${timeoutMs}ms`); abort.abort(e); reject(e); }, timeoutMs); }),
    ]);
    const idx = (r as { actionIndex?: unknown } | null)?.actionIndex;
    if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0 || idx >= tied.length) {
      return { ...heuristic, aiFallback: `invalid AI index ${String(idx)} for ${tied.length} options` };
    }
    const why = String((r as { reason?: unknown }).reason ?? '').slice(0, 200);
    return { action: tied[idx].action, reason: `ai tie-break among ${tied.length} at score ${best.score}: ${why}`, source: 'ai', pick: 'ai', score: best.score };
  } catch (err) {
    return { ...heuristic, aiFallback: `AI error: ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    clearTimeout(timer);
  }
}
