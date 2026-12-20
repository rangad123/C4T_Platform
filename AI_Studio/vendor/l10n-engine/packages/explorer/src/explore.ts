// The exploration run loop: discover -> candidates -> policy -> (workflow step | nextAction) -> exec -> discover -> observe.
// Always terminates: action budget, state cap, no useful action left, deadline (timer + AbortSignal) or a SecureBrowser stop.
import type { BrowserContext, Page, Route, WebSocketRoute } from 'playwright';
import { BrowserCrashedError, NavigationBlockedError, ScanLimitError, parseScope, type SecureBrowser } from '@l10n/browser';
import { scopeKey, type Finding } from '@l10n/core';
import { allChecks } from '@l10n/checks';
import { actionKey, candidateActions, checkPolicy, isDestructiveUrl, policyIndex, submitsForm, type Action, type Policy } from './actions.ts';
import { createCoverage, type Coverage, type StopReason } from './coverage.ts';
import { nextAction, noveltyKey, queryClassKey, type AiPicker, type HistoryEntry, type PickSource } from './select.ts';
import { normalizeUrl, routeKey, stateKey, type PageSnapshot } from './state.ts';
import { planWorkflows, type Workflow } from './workflows.ts';
import { discover, sitemapUrls } from './discovery.ts';
import { createExecutor, type ExecResult, type LocaleStrategy } from './executor.ts';
import { observe, urlLocale, type Observation, type ObserveContext } from './observers.ts';
import { isSensitive, REDACTED_STEP } from './evidence.ts';

export interface ExploreOptions {
  sb: SecureBrowser; page?: Page; startUrl: string; application: string; locales: string[]; baselineLocale: string;
  localeStrategy: LocaleStrategy; dataChangingAllowed: boolean; seed: number; maxActions: number; maxStates: number; deadlineMs: number;
  ai?: AiPicker; artifactsDir?: string;
  /** Extra selectors masked in screenshots (Phase 4 T01), on top of every editable field and frame. Invalid = no screenshot. */
  maskSelectors?: string[];
  /** The scope list given to launchSecureBrowser (SecureBrowser does not expose it). Unset: the start URL's origin only. */
  scope?: string[];
  /** Texts that may legitimately stay untranslated (passed to observe). */
  allowlist?: string[];
  /** Regional locales (e.g. de-AT) to probe before the main loop: a fresh context asking for each opens the site root. */
  localeVariants?: string[];
  /** Legitimate fallbacks per requested locale (e.g. { 'pt-BR': ['pt-PT'] }) for locale-negotiation. */
  localeFallbacks?: Record<string, string[]>;
  /** Check ids run on each new state (default: allChecks ids); opt-in ids such as 'locale-format' must be listed here. */
  checks?: string[];
  /** Rendered text -> resource keys (e.g. @l10n/resources buildRenderIndex); adds untranslated hits on routes without a baseline. */
  resources?: ObserveContext['resources'];
  /** Opt-in (D13, default off): with `resources`, report baseline-locale text no message renders (translation/hard-coded-candidate). */
  reportUnmapped?: boolean;
  /** Phase 4 T12/T19: see ObserveContext. */
  literalText?: ObserveContext['literalText'];
  textChecks?: ObserveContext['textChecks'];
  /** Phase 4 T13 (D6): experiments only. Unset = lexical tie-break (the default path, unchanged). */
  tieBreakSeed?: number;
  /** Phase 4 T20: see ExecutorOptions.settle. */
  settle?: 'grace' | 'idle';
  /** Phase 4 T14(a): offer `navigate` to discovered, in-scope hrefs whose route x locale was never visited (policy-checked). */
  frontier?: boolean;
  /** Phase 4 T14(b): the new-URL bonus counts route x locale (query values ignored), not the exact URL. */
  routeNovelty?: boolean;
  /** Phase 4 T14(c): at most this many candidate fills per field per route x locale (workflow steps are not capped). */
  fillCap?: number;
  /** Phase 4 (experimental, default off): 'gain' ranks variant fills of already-filled fields below navigation, lets a form
   *  filled since its last submit be submitted again, and offers only the most novel frontier targets (see approved()). */
  allocation?: 'gain';
  /** Phase 4 T14(d): form-submit and submit-vs-baseline run only in the baseline and the first k other `locales` (config order). */
  workflowLocales?: number;
  /** Phase 4 T14(e), with `frontier`: also seed it from the start origin's /sitemap.xml and from hreflang hrefs (in scope only). */
  seedFrontier?: boolean;
  /** Phase 7 T36: the contexts start signed in (auth.storageState). A step that lands on a login page is not observed,
   *  is counted in coverage.sessionLost, and the explorer reopens the last signed-in page (or ends the context). */
  signedIn?: boolean;
  /** Phase 10 T49 (default off): a link (or navigate) URL already followed earns the new-URL bonus only if the URL it landed
   *  on is unvisited, so links that redirect to a visited page (e.g. /set-lang?next=…) stop ranking as new. */
  redirectAware?: boolean;
}

export interface ExploreResult {
  findings: Finding[]; coverage: Coverage; history: HistoryEntry[];
  /** scopeKey (detector|locale|page) of every detector run on an observed state; feed to mergeRun. */
  checkedScopes: Set<string>;
  stopReason: StopReason;
  /** Message of the error when stopReason is 'error'. */
  error?: string;
  /** "METHOD origin+path" / "WS origin+path" of each request the network guard aborted: non-GET, destructive GET, any WebSocket
   *  (dataChangingAllowed=false; first 1000). Query strings, fragments and credentials are never stored. */
  blockedRequests: string[];
  /** Per finding fingerprint: the Action[] trace of the observation that first reported it (replay input; Phase 4 T27). */
  traces: Map<string, FindingTrace>;
}

/** `baselineTrace`: the trace of the base-locale state the finding was compared with. */
export interface FindingTrace { trace: Action[]; contextLocale: string; startUrl: string; requestedLocale?: string; baselineTrace?: Action[] }

/** The configured locale a URL segment or query value names: exact (case, '_' ignored), else the first with the same language. */
export function matchLocale(seg: string | null | undefined, locales: string[]): string | undefined {
  if (!seg) return undefined;
  const n = (x: string) => x.toLowerCase().replace('_', '-');
  return locales.find((l) => n(l) === n(seg)) ?? locales.find((l) => n(l).split('-')[0] === n(seg));
}

/** Injected for tests; defaults are the real browser implementations. */
export interface ExploreDeps {
  discover: (page: Page, opts: { locale: string }) => Promise<PageSnapshot>;
  createExecutor: (sb: SecureBrowser, page: Page, opts: { locales: string[]; localeStrategy: LocaleStrategy; signal?: AbortSignal; settle?: 'grace' | 'idle' }) =>
    { exec(a: Action, snap: PageSnapshot): Promise<ExecResult> };
  observe: (page: Page, obs: Observation, ctx: ObserveContext) =>
    Promise<Finding[]>;
  /** T14(e) `seedFrontier` only; default sitemapUrls. */
  sitemap?: (page: Page, origin: string, onSkip?: (reason: string) => void) => Promise<string[]>;
}

const DEFAULT_CHECK_IDS = allChecks.map((c) => c.id);
// Hard stops end the whole run; the others only end one context's share (context strategy).
const CLOSE_GRACE_MS = 1000; // context teardown allowed past the deadline (a quiet close takes 20-400 ms)
const HARD: StopReason[] =['budget-pages', 'max-states', 'scope', 'cancelled', 'error', 'browser-crashed', 'page-crashed'];

/** Origin and path only: a blocked request's query string can carry tokens or personal data. */
const bare = (url: string) => { try { const u = new URL(url); return u.origin + u.pathname; } catch { return '(invalid URL)'; } };

const LOGIN_PATH = /(^|\/)(log-?in|sign-?in|auth|sso)(\/|\.|$)/i;
const loginPath = (url: string) => { try { return LOGIN_PATH.test(new URL(url).pathname); } catch { return false; } };
const hasPassword = (s: PageSnapshot) => s.elements.some((e) => e.visible && e.inputType === 'password');
/** T36: a 401/403 main response, or a login path or password field that the state before did not have. */
export function landedOnLogin(before: PageSnapshot | undefined, after: PageSnapshot, status?: number): boolean {
  return status === 401 || status === 403 || (hasPassword(after) && !(before && hasPassword(before))) ||
    (loginPath(after.url) && !(before && loginPath(before.url)));
}

class Stop extends Error {
  reason: StopReason;
  constructor(reason: StopReason, message: string = reason) {
    super(message);
    this.reason = reason;
  }
}

/** Rejects as soon as `signal` aborts, so a hung page call cannot outlive the deadline. */
function race<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

export async function explore(opts: ExploreOptions, deps: ExploreDeps = { discover, createExecutor, observe }): Promise<ExploreResult> {
  const t0 = Date.now();
  const end = t0 + opts.deadlineMs;
  const deadline = AbortSignal.timeout(Math.max(0, opts.deadlineMs));
  // A crashed renderer can leave a page call pending: abort, so it cannot hang until the deadline.
  const pageCrash = new AbortController();
  const signal = AbortSignal.any([deadline, opts.sb.signal, pageCrash.signal]);
  const st = opts.localeStrategy;
  const scope = opts.scope ? parseScope(opts.scope) : undefined;
  const startOrigin = new URL(opts.startUrl).origin;
  const policy: Policy = {
    scopeAllows: (url) => { try { const u = new URL(url); return scope ? scope.allows(u.host) : u.origin === startOrigin; } catch { return false; } },
    dataChangingAllowed: opts.dataChangingAllowed,
  };

  const cov = createCoverage({ actions: opts.maxActions, ms: opts.deadlineMs });
  const timeCuts = new Set<string>(); // T118: (page, discovery pass) pairs already counted
  const history: HistoryEntry[] = [];
  const findings = new Map<string, Finding>();
  const findingTraces = new Map<string, FindingTrace>();
  const snapTraces = new WeakMap<PageSnapshot, Action[]>(); // the trace each observed state was first observed with
  const findingsByState = new Map<string, number>();
  const checkedScopes = new Set<string>();
  const visited = new Set<string>();
  // routeKey -> locale -> distinct states seen (bounded), each with how it was reached: 'submit:<formId>' or ''.
  const byRoute = new Map<string, Map<string, { s: PageSnapshot; via: string }[]>>();
  // shortcut: reproduction = the first recorded path to (state, chosen locale) plus the actions taken on it since; hidden server
  // state (cookies from submits) is not tracked; replay checks it.
  const traces = new Map<string, Action[]>();
  const sensitive = new Set<string>(); // element ids of sensitive fields filled: their values never travel on in a trace
  const skipSeen = new Set<string>();
  const lostActions = new Set<string>(); // T36: state + action that led to a login page
  const workflowsDone = new Set<string>();
  // T14(a): route x locale -> first discovered URL, and the pairs visited; T14(c): fills per route x locale x field.
  const frontier = new Map<string, string>();
  const visitedPairs = new Set<string>();
  const frontierDead = new Set<string>(); // 'gain': origin+path of navigations that did not land on their pair (a redirect never marks it visited)
  const visitedPaths = new Set<string>(), visitedNovel = new Set<string>(); // 'gain': route without query, and without query values
  const fillsDone = new Map<string, number>();
  const landed = new Map<string, string>(); // T49 redirectAware: normalized followed URL -> normalized URL it landed on
  const FRONTIER_MAX = 10;
  const formLocales = opts.workflowLocales === undefined ? undefined
    : [opts.baselineLocale, ...opts.locales.filter((l) => l !== opts.baselineLocale).slice(0, Math.max(0, opts.workflowLocales))];
  let sitemapDone = false; // T14(e): fetched once per run, not per context
  let used = 0;

  const classify = (e: unknown): Stop => {
    if (e instanceof Stop) return e;
    // Crashes first: the calls a dying browser rejects carry generic "closed" errors, not the cause.
    if (opts.sb.signal.reason instanceof BrowserCrashedError) return new Stop('browser-crashed', opts.sb.signal.reason.message);
    if (pageCrash.signal.aborted) return new Stop('page-crashed', String(pageCrash.signal.reason));
    if (e instanceof ScanLimitError && e.reason !== 'aborted') return new Stop(e.reason === 'pages' ? 'budget-pages' : 'budget-actions', e.message);
    if (e instanceof NavigationBlockedError) return new Stop('scope', e.message);
    if (signal.aborted || e instanceof ScanLimitError) {
      const timedOut = deadline.aborted || (opts.sb.signal.reason as Error | undefined)?.name === 'TimeoutError';
      return new Stop(timedOut ? 'deadline' : 'cancelled', String((e as Error)?.message ?? e));
    }
    return new Stop('error', (e as Error)?.message?.split('\n')[0] ?? String(e));
  };

  /** The configured locale a shown tag is: exact, else the first with the same language. */
  const fitLocale = (tag: string | null | undefined): string | undefined => {
    try {
      const c = Intl.getCanonicalLocales(tag ?? [])[0];
      if (!c) return undefined;
      const lang = new Intl.Locale(c).language;
      return opts.locales.find((l) => Intl.getCanonicalLocales(l)[0] === c) ?? opts.locales.find((l) => new Intl.Locale(l).language === lang);
    } catch {
      return undefined;
    }
  };

  /** `probe`: a regional-locale probe (contextLocale = the variant): site root, then reload and one in-nav click. */
  async function runContext(page: Page, contextLocale: string, switchLocales: string[], limit: { actions: number; until: number }, probe?: string): Promise<StopReason> {
    const executor = deps.createExecutor(opts.sb, page, { locales: opts.locales, localeStrategy: st, signal, ...(opts.settle && { settle: opts.settle }) });
    const startUrl = probe ? new URL('/', opts.startUrl).href : opts.startUrl;
    page.once('crash', () => pageCrash.abort('the page renderer crashed'));
    const obsCtx = { application: opts.application, baselineLocale: opts.baselineLocale, artifactsDir: opts.artifactsDir, maskSelectors: opts.maskSelectors, startUrl, contextLocale,
      allowlist: opts.allowlist, locales: opts.locales, localeFallbacks: opts.localeFallbacks, checks: opts.checks,
      resources: opts.resources, reportUnmapped: opts.reportUnmapped, literalText: opts.literalText, textChecks: opts.textChecks };
    let chosenLocale: string | undefined = st.kind === 'context' && !probe ? contextLocale : undefined;
    const labelOf = (url: string): string => {
      if (st.kind === 'context' && !probe) return contextLocale;
      let fromUrl: string | undefined;
      try {
        const u = new URL(url);
        fromUrl = matchLocale(st.kind === 'path' ? u.pathname.split('/')[1] : st.kind === 'query' ? u.searchParams.get(st.param) : null, opts.locales);
      } catch { /* about:blank etc. */ }
      return fromUrl ?? chosenLocale ?? opts.baselineLocale;
    };
    const livePair = (url: string) => { const l = labelOf(url); return `${routeKey(url, l)} ${l}`; };
    // T14(e): sitemap and hreflang URLs enter the frontier only when in scope; approved() still policy-checks each navigate.
    const seedFrontier = (urls: (string | undefined)[], base: string) => {
      for (const x of urls) try {
        const u = new URL(x ?? '', base);
        if (x === undefined || !/^https?:$/.test(u.protocol) || !policy.scopeAllows(u.href)) continue;
        if (!frontier.has(livePair(u.href))) frontier.set(livePair(u.href), u.href.split('#')[0]);
      } catch { /* bad URL */ }
    };
    const snapshot = async () => {
      const s = await race(deps.discover(page, { locale: labelOf(page.url()) }), signal);
      // T118/T128: a pass discovery's time or work cap cut short left part of the page unread; counted once per page, kind and pass.
      for (const [kind, passes] of [['time', s.timeCut], ['work', s.workCut]] as const) for (const pass of passes ?? []) {
        const k = `${normalizeUrl(s.url)} ${kind} ${pass}`;
        if (!timeCuts.has(k)) { timeCuts.add(k); cov.record({ type: 'action-skipped', reason: `discovery ${kind} cut: ${pass}` }); }
      }
      return s;
    };
    // Probe states replay from the probe's own context and root, so their traces never serve the main loop.
    const traceKey = (key: string) => `${key} ${chosenLocale ?? ''}${probe ? ` probe:${probe}` : ''}`;
    // T108: every part of a step that grows with the page stops at the deadline (T100 covers the candidate filter).
    const due = () => { if (Date.now() >= limit.until) throw new Stop('deadline'); };

    // T15 state graph: shortest known path per trace node, and the edges (from, to, actions taken in `from` incl. the step).
    const best = new Map<string, Action[]>();
    const edges: { from: string; to: string; seg: Action[] }[] = [];
    const relax = () => { // Bellman-Ford over a few hundred edges: a shorter path to a node shortens its descendants too
      for (let changed = true, n = 0; changed && n <= edges.length; n++) {
        changed = false;
        for (const e of edges) {
          const p = best.get(e.from);
          if (p && (!best.has(e.to) || p.length + e.seg.length < best.get(e.to)!.length)) { best.set(e.to, [...p, ...e.seg]); changed = true; }
        }
      }
    };

    const shapes = new WeakMap<PageSnapshot, string>(); // T111: see()'s locale-free key, once per snapshot like stateKey
    const discovered = new Set<string>(); // T111: hrefs already recorded (recording one parses it again); nav links repeat on every state
    async function see(after: PageSnapshot, o: { before?: PageSnapshot; action?: Action; exec?: ExecResult; trace: Action[]; shortTrace?: Action[]; requestedLocale?: string }): Promise<void> {
      due(); // before any bookkeeping, so a state is either fully seen or not at all
      const key = stateKey(after);
      const newState = !visited.has(key);
      // T111: links resolved before any bookkeeping, at the deadline's pace (20,000 links take 50-200 ms).
      const hrefs = newState ? after.elements.map((e) => {
        due();
        try { return e.href === undefined ? undefined : new URL(e.href, after.url).href; } catch { return undefined; }
      }) : [];
      if (!traces.has(traceKey(key))) traces.set(traceKey(key), o.trace);
      if (newState) {
        visited.add(key);
        cov.record({ type: 'state', key });
        cov.record({ type: 'page-visited', url: after.url });
        cov.record({ type: 'locale', locale: after.locale });
        cov.record({ type: 'route', key: `${routeKey(after.url, after.locale)} ${after.locale}` });
        visitedPairs.add(`${routeKey(after.url, after.locale)} ${after.locale}`);
        visitedPaths.add(routeKey(after.url, after.locale).split('?')[0]);
        visitedNovel.add(noveltyKey(after.url, after.locale));
        after.elements.forEach((e, i) => {
          cov.record({ type: 'element-discovered', key: `${key}#${e.id}` });
          const href = hrefs[i];
          if (href === undefined) return; // no or bad href
          if (!discovered.has(href)) { discovered.add(href); cov.record({ type: 'page-discovered', url: href }); }
          // labelOf can change with chosenLocale, so a repeated href may still reach a new pair
          if (!opts.frontier || probe || !/^https?:$/.test(new URL(href).protocol)) return;
          const pair = livePair(href);
          if (!frontier.has(pair)) frontier.set(pair, href.split('#')[0]);
        });
        if (opts.frontier && opts.seedFrontier && !probe) seedFrontier((after.localeLinks ?? []).map((l) => l.href), after.url);
        for (const id of opts.checks ?? DEFAULT_CHECK_IDS) checkedScopes.add(scopeKey({ detector: `checks/${id}`, locale: after.locale, page: after.url }));
      }
      const rk = routeKey(after.url, after.locale);
      const seen = byRoute.get(rk) ?? new Map<string, { s: PageSnapshot; via: string }[]>();
      byRoute.set(rk, seen);
      const mine = seen.get(after.locale) ?? [];
      seen.set(after.locale, mine);
      // stateKey ignores text (a role=alert message is not an element), so a form after a failed submit often has the clean
      // form's key: the path taken tells them apart.
      const a = o.action;
      const formId = a?.kind === 'submit' ? a.formId
        : a?.kind === 'click' ? o.before?.elements.find((e) => e.id === a.elementId && submitsForm(e))?.formId : undefined;
      const via = formId ? `submit:${formId}` : '';
      const i = mine.findIndex((m) => stateKey(m.s) === key && m.via === via);
      // The latest baseline submit is the one made with the values a target-locale submit repeats next (submit-vs-baseline).
      if (i >= 0 && via) mine[i] = { s: after, via };
      else if (i < 0 && mine.length < 10) mine.push({ s: after, via });
      // Locale- and direction-free structure, so /en/checkout after a failed submit pairs with /fr/checkout after one.
      const shape = (s: PageSnapshot) => shapes.get(s) ?? shapes.set(s, stateKey({ ...s, url: routeKey(s.url, s.locale), locale: '', dir: '' })).get(s)!;
      const match = (l: string) => {
        const list = seen.get(l) ?? [];
        const k = shape(after);
        return (list.find((m) => shape(m.s) === k && m.via === via) ?? list.find((m) => shape(m.s) === k) ?? list[0])?.s;
      };
      const baseline = after.locale !== opts.baselineLocale ? match(opts.baselineLocale) : undefined;
      const peers = [...seen.keys()].filter((l) => l !== after.locale && l !== opts.baselineLocale).map(match).filter((p): p is PageSnapshot => !!p);
      const unmapped = opts.resources && opts.reportUnmapped && after.locale === opts.baselineLocale;
      if (baseline || unmapped || (opts.resources && after.locale !== opts.baselineLocale)) {
        // The observer compares every text with the baseline here; page as observers.ts pageOf (typed query values removed).
        const typed = o.trace.flatMap((a) => (a.kind === 'fill' && a.value.trim() ? [a.value] : []));
        let page = after.url;
        try {
          const u = new URL(after.url);
          for (const [k, v] of [...u.searchParams]) if (typed.includes(v)) u.searchParams.delete(k);
          page = u.toString();
        } catch { /* keep the raw URL */ }
        if (unmapped) checkedScopes.add(scopeKey({ detector: 'explorer/hard-coded-candidate', locale: after.locale, page }));
        else checkedScopes.add(scopeKey({ detector: 'explorer/untranslated-rendered-text', locale: after.locale, page }));
        if (baseline) checkedScopes.add(scopeKey({ detector: 'explorer/locale-format', locale: after.locale, page }));
      }
      const obs: Observation = { ...o, after, chosenLocale, ...(baseline && { baseline }), ...(peers.length && { peers }), newState };
      if (!snapTraces.has(after)) snapTraces.set(after, o.trace);
      const found = await race(deps.observe(page, obs, obsCtx), signal);
      for (const f of found) {
        if (findings.has(f.fingerprint)) continue;
        findings.set(f.fingerprint, f);
        findingTraces.set(f.fingerprint, { trace: o.trace, contextLocale, startUrl, ...(o.requestedLocale && { requestedLocale: o.requestedLocale }),
          ...(baseline && { baselineTrace: snapTraces.get(baseline) }) });
        findingsByState.set(key, (findingsByState.get(key) ?? 0) + 1);
      }
      if (newState && visited.size >= opts.maxStates) throw new Stop('max-states');
    }

    /** Approved candidates; each denial is counted once per state and action. */
    function approved(snap: PageSnapshot, key: string): Action[] {
      const rl = `${routeKey(snap.url, snap.locale)} ${snap.locale}`;
      const offered = candidateActions(snap, switchLocales, opts.seed, due)
        .filter((a) => !(opts.fillCap !== undefined && a.kind === 'fill' && (fillsDone.get(`${rl} ${a.elementId}`) ?? 0) >= opts.fillCap));
      if (opts.frontier && !probe) {
        let open = [...frontier].filter(([pair, url]) => !visitedPairs.has(pair) && url !== snap.url);
        if (opts.allocation === 'gain') {
          // A URL without a locale in it reaches the current locale's pair, not the one it was discovered in (prompt 48):
          // re-key every target by the pair it would reach now, so /search is a target again after each locale switch.
          open = [...new Set(frontier.values())].map((url): [string, string] => [livePair(url), url])
            .filter(([pair, url]) => !visitedPairs.has(pair) && url !== snap.url);
          // Ranked only among targets that can still be reached: a policy-denied or already-tried (redirecting) target
          // would otherwise stay "most novel" for the whole run and block every other class (prompt 47).
          open = open.filter(([pair, url]) => !frontierDead.has(bare(url)) && checkPolicy({ kind: 'navigate', url }, snap, policy).allowed);
          // Most novel first, and only that class: a route never seen in any locale, then a new locale or query shape of a
          // seen route, then targets that differ only by query values (so query-value variants cannot crowd out real routes).
          const cls = (url: string) => { const l = labelOf(url); return !visitedPaths.has(routeKey(url, l).split('?')[0]) ? 0 : !visitedNovel.has(noveltyKey(url, l)) ? 1 : 2; };
          const ranked = open.map((e) => ({ e, c: cls(e[1]) }));
          const best = Math.min(...ranked.map((x) => x.c));
          open = ranked.filter((x) => x.c === best).map((x) => x.e);
          if (best === 2) for (const [, url] of open.slice(0, FRONTIER_MAX)) variantUrls.add(url);
        }
        for (const [, url] of open.slice(0, FRONTIER_MAX)) offered.push({ kind: 'navigate', url });
      }
      const ix = policyIndex(snap); // T105: page lookups built once per step, not once per candidate
      return offered.filter((a) => {
        // T100: the policy checks are the long synchronous part of a step on a huge DOM.
        if (Date.now() >= limit.until) throw new Stop('deadline');
        if (lostActions.has(`${key} ${actionKey(a)}`)) return false;
        const r = checkPolicy(a, snap, policy, ix);
        if (!r.allowed && !skipSeen.has(`${key} ${actionKey(a)}`)) {
          skipSeen.add(`${key} ${actionKey(a)}`);
          cov.record({ type: 'action-skipped', reason: r.reason });
        }
        return r.allowed;
      });
    }

    const variantUrls = new Set<string>(); // 'gain': frontier targets that are query-value variants only
    let wf: { w: Workflow; i: number } | undefined;
    let pick: PickSource | undefined; // T23: set only when nextAction chose the action
    async function choose(snap: PageSnapshot, key: string): Promise<Action | null> {
      const candidates = approved(snap, key);
      pick = undefined;
      if (wf) {
        const a = wf.w.steps[wf.i];
        const r = checkPolicy(a, snap, policy);
        if (r.allowed) return a;
        cov.record({ type: 'action-skipped', reason: r.reason });
        wf = undefined;
      }
      // submit-vs-baseline returns by navigate, which restores the target locale only when the URL carries it.
      const urlLocales = st.kind === 'path' || st.kind === 'query';
      due();
      for (const w of planWorkflows(snap, { locales: switchLocales, seed: opts.seed, tick: due, ...(urlLocales && { baselineLocale: opts.baselineLocale }), ...(formLocales && { formLocales }) })) {
        due();
        if (workflowsDone.has(w.key)) continue;
        workflowsDone.add(w.key);
        const denied = w.steps.map((a) => checkPolicy(a, snap, policy)).find((r) => !r.allowed);
        if (denied && !denied.allowed) {
          cov.record({ type: 'action-skipped', reason: denied.reason });
          continue;
        }
        cov.record({ type: 'workflow-attempted', name: w.name });
        wf = { w, i: 0 };
        return w.steps[0];
      }
      due();
      const sel = await nextAction({
        state: snap, history, candidates, visitedStates: visited, locales: opts.locales, findingsByState,
        budgetLeft: { actions: limit.actions - used, ms: limit.until - Date.now() }, queryVariantUrls: variantUrls, ...(opts.redirectAware && { landed }),
      }, { ai: opts.ai, tieBreakSeed: opts.tieBreakSeed, routeNovelty: opts.routeNovelty, gain: opts.allocation === 'gain', tick: due });
      pick = sel?.pick;
      return sel?.action ?? null;
    }

    try {
      const start = await race(executor.exec({ kind: 'navigate', url: startUrl }, {
        url: 'about:blank', locale: contextLocale, title: '', lang: null, dir: 'ltr', elements: [], forms: [], textSample: '',
      }), signal);
      if (!start.ok) throw new Stop('error', `start URL failed: ${start.error ?? start.denied ?? 'unknown'}`);
      let snap = await snapshot();
      if (opts.signedIn && landedOnLogin(undefined, snap, start.status)) {
        cov.record({ type: 'session-lost', url: bare(snap.url) });
        return 'session-lost';
      }
      if (probe) {
        used++;
        cov.record({ type: 'action-attempted', kind: 'navigate' });
        // Label probe states by the configured locale the site showed, so checks and locale-not-persisted expect that one.
        chosenLocale = fitLocale(urlLocale(snap.url) ?? snap.lang);
        snap = { ...snap, locale: labelOf(snap.url) };
      }
      let cur: Action[] = []; // reproduction trace of the page as it is now
      let inState: Action[] = []; // T15: actions taken since entering the current state (fills before a submit)
      const startNode = traceKey(stateKey(snap));
      best.set(startNode, []);
      await see(snap, { exec: start, trace: cur, shortTrace: [], ...(probe && { requestedLocale: probe }) });
      if (opts.frontier && opts.seedFrontier && !probe && !sitemapDone) {
        sitemapDone = true;
        // T88: a soft-404 sitemap is counted in coverage.actionsSkipped["not a sitemap"]
        seedFrontier(await race((deps.sitemap ?? sitemapUrls)(page, startOrigin, (reason) => cov.record({ type: 'action-skipped', reason })), signal), startOrigin);
      }
      let probeStep = 0;
      // Persistence after negotiation: reload, then the first usable in-nav link (not a language link); the existing
      // locale-not-persisted detector judges both steps.
      const probeAction = (s: PageSnapshot): Action | null => {
        if (probeStep++ === 0) return { kind: 'reload' };
        if (probeStep > 2) return null;
        const langLinks = new Set((s.localeLinks ?? []).map((l) => l.selector));
        const nav = s.elements.find((e) => e.visible && e.enabled && e.inNav && e.href !== undefined && !langLinks.has(e.selector) &&
          (due(), checkPolicy({ kind: 'click', elementId: e.id }, s, policy).allowed));
        return nav ? { kind: 'click', elementId: nav.id } : null;
      };
      for (;;) {
        if (signal.aborted) throw classify(signal.reason);
        if (Date.now() >= limit.until) return 'deadline';
        if (used >= limit.actions) return 'budget-actions';
        const key = stateKey(snap);
        const action = probe ? probeAction(snap) : await choose(snap, key);
        if (!action) return 'no-candidates';
        const trace = [...cur, action];
        const fromNode = traceKey(key);
        const exec = await race(executor.exec(action, snap), signal);
        used++;
        cov.record({ type: 'action-attempted', kind: action.kind });
        if (action.kind === 'fill') { const fk = `${routeKey(snap.url, snap.locale)} ${snap.locale} ${action.elementId}`; fillsDone.set(fk, (fillsDone.get(fk) ?? 0) + 1); }
        if ('elementId' in action) cov.record({ type: 'element-exercised', key: `${key}#${action.elementId}` });
        if (action.kind === 'switch-locale' && exec.ok) chosenLocale = action.locale;
        if (wf) {
          if (!exec.ok) wf = undefined;
          else if (++wf.i >= wf.w.steps.length) {
            cov.record({ type: 'workflow-completed', name: wf.w.name });
            wf = undefined;
          }
        }
        let after = await snapshot();
        if (opts.signedIn && landedOnLogin(snap, after, exec.status)) {
          // T36: never explore the login page; leave this branch and reopen the last signed-in page.
          cov.record({ type: 'session-lost', url: bare(after.url) });
          lostActions.add(`${key} ${actionKey(action)}`);
          wf = undefined;
          const back = await race(executor.exec({ kind: 'navigate', url: snap.url }, after), signal);
          used++;
          cov.record({ type: 'action-attempted', kind: 'navigate' });
          after = await snapshot();
          if (!back.ok || landedOnLogin(snap, after, back.status)) {
            cov.record({ type: 'session-lost', url: bare(after.url) });
            return 'session-lost';
          }
          cur = traces.get(traceKey(key)) ?? cur;
          inState = [];
          snap = after;
          continue;
        }
        const afterKey = stateKey(after);
        if (opts.redirectAware && exec.ok) {
          const el = action.kind === 'click' ? snap.elements.find((e) => e.id === action.elementId) : undefined;
          try {
            const href = action.kind === 'navigate' ? action.url : el?.href !== undefined ? new URL(el.href, snap.url).href : undefined;
            if (href) landed.set(normalizeUrl(href), normalizeUrl(after.url));
          } catch { /* bad href */ }
        }
        // A path that redirects (or fails) is dead for every locale; one that lands is retired by visitedPairs alone.
        if (action.kind === 'navigate' && opts.allocation === 'gain' && `${routeKey(after.url, after.locale)} ${after.locale}` !== livePair(action.url)) frontierDead.add(bare(action.url));
        history.push({ stateKey: key, action, resultStateKey: afterKey, resultUrl: after.url, resultLocale: after.locale, ...(opts.allocation === 'gain' && { classKey: queryClassKey(snap) }), ...(pick && { pick }) });
        if (action.kind === 'fill' && isSensitive(snap.elements.find((e) => e.id === action.elementId))) sensitive.add(action.elementId);
        const redact = (xs: Action[]) => xs.map((x) => (x.kind === 'fill' && sensitive.has(x.elementId) ? { ...x, value: REDACTED_STEP } : x));
        const seg = redact([...inState, action]);
        // `back` depends on browser history, not on the state: it never enters the graph, and its observation keeps the full trace.
        const viaBack = seg.some((x) => x.kind === 'back');
        let shortTrace = best.has(fromNode) && !viaBack ? [...best.get(fromNode)!, ...seg] : trace;
        if (afterKey !== key && !viaBack) {
          edges.push({ from: fromNode, to: traceKey(afterKey), seg });
          // A URL jump from the start state, unless this step completes a form (a GET would drop it); replay verifies it, the full trace backs it.
          const jump: Action = { kind: 'navigate', url: after.url };
          if (!probe && /^https?:/.test(after.url) && !seg.some((x) => x.kind === 'fill' || x.kind === 'submit' || (x.kind === 'click' && snap.elements.some((e) => e.id === x.elementId && submitsForm(e)))) &&
            checkPolicy(jump, snap, policy).allowed) edges.push({ from: startNode, to: traceKey(afterKey), seg: [jump] });
          relax();
          // The shortest known path to the new state (findings that depend on the step itself fall back to the full trace).
          shortTrace = best.get(traceKey(afterKey)) ?? shortTrace;
        }
        await see(after, { before: snap, action, exec, trace, shortTrace });
        // stateKey ignores field values, so a fill keeps the state: it must stay in the trace or replay submits an empty form.
        // A changed state restarts from its first recorded trace, which keeps traces short.
        cur = redact(afterKey !== key ? traces.get(traceKey(afterKey))! : exec.ok ? trace : cur);
        inState = afterKey !== key ? [] : exec.ok ? seg : inState;
        snap = after;
      }
    } catch (e) {
      const stop = classify(e);
      if (stop.reason === 'error') error = stop.message;
      return stop.reason;
    }
  }

  let error: string | undefined;
  let stopReason: StopReason = 'no-candidates';
  const created: BrowserContext[] = [];
  // Network-level guarantee behind checkPolicy: JS (fetch, XHR, sendBeacon, requestSubmit) can change data from a control
  // the snapshot shows as harmless. Added after SecureBrowser's route, so it runs first and falls back to the scope route.
  const blockedRequests: string[] = [];
  const guarded: BrowserContext[] = [];
  const block = (reason: string, line: string) => {
    cov.record({ type: 'action-skipped', reason });
    if (blockedRequests.length < 1000) blockedRequests.push(line.slice(0, 500));
  };
  const nonGetGuard = (route: Route) => {
    const req = route.request();
    const safeMethod = ['GET', 'HEAD', 'OPTIONS'].includes(req.method());
    // Script-made GETs (fetch, img, location, iframe, prefetch) to /logout, ?action=delete etc. get the same test as links.
    if (safeMethod && !isDestructiveUrl(req.url())) return route.fallback();
    block(safeMethod ? 'destructive-get-blocked' : 'non-get-blocked', `${req.method()} ${bare(req.url())}`);
    return route.abort('blockedbyclient');
  };
  // WebSocket frames bypass HTTP routes entirely: never open one (no handshake, no frames). Once the run ends the
  // route stays installed (Playwright cannot remove one), so it passes through for a caller's page that outlives the run.
  let guarding = true;
  const wsGuard = (ws: WebSocketRoute) => {
    if (!guarding) return void ws.connectToServer();
    block('websocket-blocked', `WS ${bare(ws.url())}`);
    return ws.close({ code: 1008, reason: 'blocked by exploration safety policy' });
  };
  const guard = async (ctx: BrowserContext) => {
    if (opts.dataChangingAllowed) return;
    await ctx.route('**/*', nonGetGuard);
    await ctx.routeWebSocket(() => true, wsGuard);
    // routeWebSocket only sees frames: a dedicated/shared worker's WebSocket bypasses it, so pages get no workers.
    // shortcut: an init script cannot be removed, so a caller's page keeps workers disabled after the run; fine for scans.
    await ctx.addInitScript(() => { for (const k of ['Worker', 'SharedWorker']) Object.defineProperty(globalThis, k, { value: undefined, configurable: false }); });
    guarded.push(ctx);
  };
  const newPage = async (locale: string) => {
    const ctx = await opts.sb.newContext({ locale });
    created.push(ctx);
    await guard(ctx);
    return ctx.newPage();
  };
  try {
    let hardStop = false;
    // Probes count against maxActions (navigate + reload + nav click each) and share the deadline.
    for (const variant of opts.localeVariants ?? []) {
      if (used >= opts.maxActions) break;
      stopReason = await runContext(await newPage(variant), variant, [], { actions: Math.min(opts.maxActions, used + 3), until: end }, variant);
      if ((hardStop = HARD.includes(stopReason) || signal.aborted)) break;
    }
    if (hardStop) { /* a probe ended the run */ } else if (st.kind === 'context') {
      // One context per locale (the browser locale is the switch), baseline first so later locales have baselines.
      const order = [opts.baselineLocale, ...opts.locales.filter((l) => l !== opts.baselineLocale)];
      for (const [i, locale] of order.entries()) {
        const left = order.length - i;
        const share = { actions: used + Math.floor((opts.maxActions - used) / left), until: Date.now() + (end - Date.now()) / left };
        stopReason = await runContext(await newPage(locale), locale, [], share);
        if (HARD.includes(stopReason) || (stopReason === 'deadline' && signal.aborted)) break;
      }
    } else {
      if (opts.page) await guard(opts.page.context());
      const page = opts.page ?? await newPage(opts.baselineLocale);
      stopReason = await runContext(page, opts.baselineLocale, opts.locales, { actions: opts.maxActions, until: end });
    }
  } catch (e) {
    stopReason = classify(e).reason; // newContext/newPage failures
    if (stopReason === 'error') error = (e as Error)?.message;
  } finally {
    guarding = false;
    const teardown = (async () => {
      for (const c of guarded) await c.unroute('**/*', nonGetGuard).catch(() => {}); // a caller's page outlives the run
      for (const c of created) await c.close().catch(() => {});
    })();
    // T92: a close slowed by a loaded host must not outlive the deadline; one left running ends with sb.close().
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([teardown, new Promise((r) => { timer = setTimeout(r, Math.max(0, end - Date.now()) + CLOSE_GRACE_MS); })]);
    clearTimeout(timer);
  }
  cov.record({ type: 'elapsed', ms: Date.now() - t0 });
  cov.record({ type: 'stop', reason: stopReason });
  return { findings: [...findings.values()], coverage: cov.snapshot(), history, checkedScopes, stopReason, ...(error && { error }), blockedRequests, traces: findingTraces };
}
