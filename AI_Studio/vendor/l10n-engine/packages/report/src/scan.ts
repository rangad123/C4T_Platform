// Prompt 76: the scan as an in-process function (moved from scripts/scan-main.ts, which is now a thin CLI wrapper around it).
// Config → (validated, before any browser) → resources → fixed pages × locales × viewports → exploration + replay → baseline
// comparison → report. Nothing is printed and the process is never exited; screenshots go to `outDir`, nothing else is written
// unless the caller asks (pseudo mode, history).
import { globSync, readFileSync } from 'node:fs';
import { matchesGlob, relative, resolve } from 'node:path';
import { execSync } from 'node:child_process'; // T25 pseudo.build hook
import { createHash } from 'node:crypto'; // T143 sheet bodies
import { canonicalPage, recordRun, scopeKey, transition, viewportFingerprint, withPageIdentity, type Finding, type Store } from '@l10n/core';
import { launchSecureBrowser, measureEnvironment, type SecureBrowser } from '@l10n/browser';
import { attachElementCrop, createExecutor, discover, SETTLE, explore, isDestructiveUrl, observe, observeLocaleFormats, ownerOnlyDir, replayShortFirst, routeKey, type Action, type ExecResult, type PageSnapshot, type ReplayOutcome } from '@l10n/explorer';
import { allChecks, installHelpers, runChecksAtViewports, VIEWPORT_SENSITIVE, captureLayout, compareLayouts, type InPageHelpers, type Layout } from '@l10n/checks';
import { buildPluralIndex, buildRenderIndex, checkConsistency, missingKeyHint, parseGlossary, parseResource, referenceFrom, validateResources, writePseudoResources, type Glossary, type ResourceFile } from '@l10n/resources';
import { createLlmClient, loadLlmConfig, pairsFrom, reviewTranslations, type DailyLedger, type LlmConfig } from '@l10n/linguistic-ai';
import { ConfigError, resolveConfig, type ScanConfig } from './config.ts';
import { compare, createBaseline, exitCode, type Baseline } from './verdict.ts';
import { buildReport, type ScanReport } from './reporters.ts';
import type { BrowserContext, Page, Request } from 'playwright';

/** One step of a running scan. `message` is a human-readable line (the CLI prints it); the other fields are for progress bars. */
export interface ScanProgress {
  phase: 'setup' | 'resources' | 'ai-review' | 'static' | 'static-replay' | 'explore' | 'explore-replay' | 'report';
  message?: string; engine?: string; locale?: string; page?: string; done?: number; total?: number;
}

/** E11: how long a browser may work (ms): `perCheck` for each page it opens, at least `least` and at most `most`, and `page` for one page,
 *  so a hanging page ends alone. A scan of fixed pages uses two browsers per engine, one after the other: the pages, then their re-check. */
const LIMITS = { perCheck: 60_000, least: 15 * 60_000, most: 40 * 60_000, page: 5 * 60_000 };

export interface RunScanInput {
  /** The content of an l10n.config.json (config.schema.json); validated before any browser starts. */
  config: unknown;
  /** Overrides config.url. */
  url?: string;
  /** Where config-relative paths (resources, glossary, auth.storageState, pseudo) resolve. Default: the working directory. */
  baseDir?: string;
  /** Screenshots and element crops; report artifact paths point here. Created owner-only. */
  outDir: string;
  /** In-memory project files keyed by baseDir-relative POSIX path (resource files, glossary, storageState); used instead of the disk when given. */
  files?: Record<string, string>;
  /** The signed-in browser state (Playwright storageState); overrides config.auth. Never copied into the report. */
  storageState?: { cookies?: unknown[]; origins?: unknown[] };
  /** A parsed baseline (parseBaseline) to compare against; `baselinePath` only names it in messages and the report. */
  baseline?: Baseline;
  baselinePath?: string;
  /** Return a new baseline (result.baseline) when the scan completes; a given `baseline` is then only checked for compatibility. */
  updateBaseline?: boolean;
  /** T25: write the pseudo resources under baseDir, run config.pseudo.build there, and scan the pseudo locale only (disk only). */
  pseudo?: boolean;
  /** T33 aiReview's model. Undefined: read from process.env as the CLI does; null: none (aiReview then fails the config). */
  llm?: LlmConfig | null;
  /** The daily request counter for the LLM (default: the repo's .data/llm-ledger.json). */
  ledger?: DailyLedger;
  /** T28: record the run in this history store. */
  history?: Store;
  /** Include scan.environment (OS, Node, ICU, busy host processes) in the report. Default true. */
  includeEnvironment?: boolean;
  /** Abort: browsers are closed, no new one starts, LLM requests stop; runScan then rejects with the signal's reason. */
  signal?: AbortSignal;
  onProgress?: (e: ScanProgress) => void;
  /** Test seam: smaller time limits (ms). */
  limits?: Partial<typeof LIMITS>;
}

export interface RunScanResult {
  report: ScanReport;
  /** 0 pass, 1 new build-failing findings, 2 execution error (also in report.scan.errors). */
  exitCode: 0 | 1 | 2;
  /** With updateBaseline and a complete scan: the new baseline (write it with JSON.stringify). */
  baseline?: Baseline;
  /** With history: the run's history counts. */
  history?: ReturnType<typeof recordRun>['summary'];
}

// T35: with no canonicalOrigin, pages on the scanned origin are hashed on this fixed origin, so a port or host change keeps fingerprints.
const SCANNED_ORIGIN = 'https://scanned-origin.invalid';
const posix = (p: string) => p.replaceAll('\\', '/');

/**
 * Runs one scan. Throws ConfigError (before any browser starts) when the input is invalid, and the signal's reason when aborted.
 * Scans may run at once in one process: each has its own browsers and fingerprint identity.
 */
export async function runScan(input: RunScanInput): Promise<RunScanResult> {
  input.signal?.throwIfAborted();
  const say = (e: ScanProgress) => { try { input.onProgress?.(e); } catch { /* a failing listener must not break the scan */ } };
  // ---- 1. Config, resources, sign-in state and baseline: every check that can fail does so before a browser starts. ----
  let cfg: ScanConfig = resolveConfig(input.config, { url: input.url });
  const baseDir = resolve(input.baseDir ?? '.');
  const OUT = input.outDir;
  /** Config-relative path → POSIX path relative to the working directory (how findings, SARIF and reports show it). */
  const local = (p: string) => posix(relative(process.cwd(), resolve(baseDir, p)));
  const key = (p: string) => posix(relative(baseDir, resolve(baseDir, p)));
  const read = (p: string): string => {
    const k = key(p);
    if (input.files) { if (k in input.files) return input.files[k]; throw Object.assign(new Error('not in files'), { code: 'ENOENT' }); }
    return readFileSync(resolve(baseDir, p), 'utf8');
  };
  const glob = (g: string) => (input.files ? Object.keys(input.files).filter((k) => matchesGlob(k, g)) : globSync(g, { cwd: baseDir }).map(posix));
  const why = (e: unknown) => (e as NodeJS.ErrnoException).code ?? (e as Error).message;

  interface ResourceSet { groups: { base: ResourceFile; targets: ResourceFile[]; reference?: boolean }[]; files: ResourceFile[]; glossary?: Glossary }
  const loadResources = (r: NonNullable<ScanConfig['resources']>): ResourceSet => {
    const problems: string[] = [];
    const parse = (p: string) => { try { return parseResource(local(p), read(p)); } catch (e) { problems.push(`resources: cannot read ${p}: ${why(e)}`); return []; } };
    const [base] = parse(r.base);
    const paths = new Set<string>();
    for (const g of r.files) {
      const hits = glob(g).filter((p) => resolve(baseDir, p) !== resolve(baseDir, r.base));
      if (!hits.length) problems.push(`resources.files: ${JSON.stringify(g)} matches no file`);
      hits.sort().forEach((p) => paths.add(p));
    }
    let glossary: Glossary | undefined;
    if (r.glossary) {
      try { const g = parseGlossary(local(r.glossary), read(r.glossary)); glossary = g.glossary; problems.push(...g.problems.map((p) => `resources.glossary: ${p.message}`)); }
      catch (e) { problems.push(`resources.glossary: cannot read ${r.glossary}: ${why(e)}`); }
    }
    if (problems.length || !base) throw new ConfigError(problems.length ? problems : [`resources.base: ${r.base} has no messages`]);
    // As scripts/stage1.ts: monolingual files are compared with the base; a bilingual file (PO, XLIFF, CSV) with its own source,
    // and with the base's messages too when `reference` is on.
    const plain: ResourceFile[] = [], groups: ResourceSet['groups'] = [];
    const files = [base];
    for (const p of paths) {
      const parsed = parse(p);
      files.push(...parsed);
      if (parsed.length > 1) { const src = parsed.find((f) => f.locale === base.locale) ?? parsed[0]; groups.push({ base: src, targets: parsed.filter((f) => f !== src), reference: r.reference }); }
      else plain.push(...parsed);
    }
    if (problems.length) throw new ConfigError(problems);
    return { groups: [{ base, targets: plain }, ...groups], files, glossary };
  };

  let resources: ResourceSet | undefined;
  let baseline = input.baseline;
  const baselineName = input.baselinePath ?? 'baseline';
  const pageOrigin = cfg.canonicalOrigin ?? SCANNED_ORIGIN;
  /** T30: the signed-in state, read once here; kept out of `cfg` (which reports copy) and never logged. */
  let storageState = input.storageState;
  const isState = (s: any) => !!s && typeof s === 'object' && !Array.isArray(s) && ['cookies', 'origins'].every((k) => s[k] === undefined || Array.isArray(s[k]));
  if (storageState && !isState(storageState)) throw new ConfigError(['storageState is not a storageState object ({ cookies: [], origins: [] })']);
  if (cfg.resources) resources = loadResources(cfg.resources);
  if (cfg.auth && !storageState) {
    const p = cfg.auth.storageState;
    let s: any;
    // Never echo the JSON.parse message: it quotes the file's content (cookie values).
    try { s = JSON.parse(read(p)); } catch (e) { throw new ConfigError([`auth.storageState: cannot read ${p}: ${(e as NodeJS.ErrnoException).code ?? 'not valid JSON'}`]); }
    if (!isState(s)) throw new ConfigError([`auth.storageState: ${p} is not a storageState object ({ cookies: [], origins: [] })`]);
    storageState = s;
  }
  if (baseline) {
    const shown = (o?: string) => (!o || o === SCANNED_ORIGIN ? '(none)' : o);
    const vq = (v?: string[]) => (v ?? []).join(',') || '(none)';
    if (baseline.canonicalOrigin === undefined) {
      // T35: written before port-free fingerprints; its page fingerprints include the old port and host, so they can never match.
      if (!input.updateBaseline) throw new ConfigError([`baseline ${baselineName} was made before port-free fingerprints (T35): its page fingerprints include the port; re-create it with --update-baseline`]);
      baseline = undefined; // being re-created: compare nothing against it
    } else if (baseline.canonicalOrigin !== pageOrigin) throw new ConfigError([`baseline ${baselineName} was made with canonicalOrigin ${shown(baseline.canonicalOrigin)}, the config has ${shown(cfg.canonicalOrigin)}: fingerprints would not match`]);
    else if (vq(baseline.volatileQueryParams) !== vq(cfg.volatileQueryParams)) throw new ConfigError([`baseline ${baselineName} was made with volatileQueryParams ${vq(baseline.volatileQueryParams)}, the config has ${vq(cfg.volatileQueryParams)}: fingerprints would not match`]);
  }

  // T25 (pseudo): write the pseudo resources, run the user's build hook, then check only the pseudo locale, with the
  // hard-coded check added. Off by default: without `pseudo` the config's `pseudo` block is ignored.
  if (input.pseudo) {
    if (!cfg.pseudo) throw new ConfigError(['--pseudo needs a "pseudo" block (files, out) in the config']);
    if (input.files) throw new ConfigError(['pseudo mode writes resource files and runs pseudo.build: it needs baseDir on disk, not in-memory files']);
    const w = writePseudoResources(baseDir, cfg.pseudo.files, cfg.pseudo.out);
    if (w.problems.length) throw new ConfigError(w.problems);
    say({ phase: 'setup', message: `wrote ${w.written.length} pseudo resource file(s) for ${w.locale}` });
    if (cfg.pseudo.build) {
      // The command comes from the user's own config, as an npm script would; its output goes to stderr.
      try { execSync(cfg.pseudo.build, { cwd: baseDir, stdio: ['ignore', 2, 2] }); } catch (e) { throw new ConfigError([`pseudo.build failed: ${(e as Error).message.split('\n')[0]}`]); }
    }
    // predictive-overflow is dropped: the page already shows expanded text, so overflow measures it directly.
    // shortcut: fixed pages only (exploration off); explore the pseudo locale too if apps hide hard-coded text behind interactions.
    const checks = new Set([...(cfg.checks ?? [...allChecks.map((c) => c.id), 'text-leak']), 'pseudo-hard-coded']);
    checks.delete('predictive-overflow');
    const { localeFallbacks: _, ...rest } = cfg;
    cfg = { ...rest, locales: [w.locale], baselineLocale: w.locale, explore: false, checks: [...checks] };
  }

  // T33: aiReview needs an LLM config; without one the scan stops rather than silently skipping the review.
  let llm: LlmConfig | null = null;
  if (cfg.aiReview) {
    try { llm = input.llm === undefined ? loadLlmConfig() : input.llm; } catch (e) { throw new ConfigError([`aiReview: ${(e as Error).message}`]); }
    if (!llm) throw new ConfigError(['aiReview is on but no LLM is configured: set LLM_PROVIDER, LLM_MODEL, the endpoint (LLM_BASE_URL or MINIMAX_BASE_URL) with its key, and LLM_DAILY_REQUEST_CAP']);
  }

  // ---- 2. The scan, with this scan's own fingerprint identity. ----
  const origin = new URL(cfg.url).origin;
  return withPageIdentity({ from: origin, to: pageOrigin, volatileQueryParams: cfg.volatileQueryParams }, () => scan(cfg));

  async function scan(cfg: ScanConfig): Promise<RunScanResult> {
    const errors: string[] = [];
    const checkedScopes = new Set<string>();
    const startedAt = new Date().toISOString();
    const env = input.includeEnvironment === false ? undefined : await measureEnvironment();
    const STATIC_CHECKS = cfg.checks ?? [...allChecks.map((c) => c.id), 'text-leak'];
    const SCAN = new Set(cfg.scanChecks);
    const renderIndex = resources && buildRenderIndex(resources.files);
    const pluralIndex = resources && SCAN.has('plural-render') ? buildPluralIndex(resources.files) : undefined;
    const literalText = renderIndex && ((l: string, t: string) => renderIndex.literal(l, t));
    const textChecks = pluralIndex && ((x: Parameters<typeof pluralIndex.check>[0]) => pluralIndex.check(x));
    const exploreCfg = cfg.explore;
    const coverage: Record<string, unknown> = { pages: 0, dataChangingAllowed: cfg.dataChangingAllowed, explore: exploreCfg ? 'on' : 'off' };
    // Navigation stays on the start URL's origin (as in the benchmark runners); `scope` still governs every request.
    // E9: with resourceHosts "any-public", `scope` governs pages and frames, and files may come from any public host.
    const limits = { ...LIMITS, ...input.limits };
    const limitFor = (checks: number) => Math.min(limits.most, Math.max(limits.least, checks * limits.perCheck));
    const launch = async (maxPages: number, deadlineMs: number, maxActions = 1000, engine: 'chromium' | 'firefox' | 'webkit' = 'chromium') => {
      input.signal?.throwIfAborted(); // no new browser after an abort
      const sb = await launchSecureBrowser({ engine, scope: cfg.scope, ...(cfg.resourceHosts && { resourceHosts: cfg.resourceHosts }), allowPrivate: cfg.allowPrivate, allowedOrigins: [origin], maxPages, maxActions, deadlineMs,
        blockRedirect: cfg.dataChangingAllowed ? undefined : isDestructiveUrl, ...(input.signal && { signal: input.signal }) }); // T21: proxy refuses plain-HTTP redirects to destructive URLs
      // T30: every context of this browser (static pages, exploration, both replays) starts signed in.
      if (storageState) { const open = sb.newContext; sb.newContext = (c = {}) => open({ storageState: storageState as any, ...c }); }
      return sb;
    };
    /** E11: one page's work, at most limits.page; then `stop` closes the page, which ends whatever it is doing. */
    const inTime = async (stop: () => Promise<unknown>, work: () => Promise<void>): Promise<void> => {
      let late = false;
      const timer = setTimeout(() => { late = true; stop().catch(() => {}); }, limits.page);
      const check = () => { if (late) throw new Error(`it took longer than ${limits.page / 60_000} minutes, so it was not checked`); };
      try { await work(); } catch (e) { check(); throw e; } finally { clearTimeout(timer); }
      check(); // a check that throws on the closed page is caught in runChecks
    };
    const urlFor = (locale: string, path: string) => {
      const s = cfg.localeStrategy;
      if (s.kind === 'path') return `${origin}/${locale}${path}`;
      const u = new URL(path, origin);
      if (s.kind === 'query') u.searchParams.set(s.param, locale);
      return u.href; // cookie: set on the context; selector, context: the browser locale only (Accept-Language)
    };
    const freshContext = async (sb: SecureBrowser, locale: string) => {
      const context = await sb.newContext({ locale });
      if (cfg.localeStrategy.kind === 'cookie') await context.addCookies([{ name: cfg.localeStrategy.name, value: locale, url: origin }]);
      return context;
    };
    const BLANK: PageSnapshot = { url: 'about:blank', locale: cfg.baselineLocale, title: '', lang: null, dir: 'ltr', elements: [], forms: [], textSample: '' };
    /** T143: per page, each stylesheet URL's latest fetch: 'pending', or a hash of the body the browser already received (read from the
     *  browser, no new request). pageText adds them, so a cross-origin sheet (rules unreadable in the page) re-fetched with new rules is seen. */
    const sheetBodies = new WeakMap<Page, Map<string, { req: Request; body: string | Promise<string> }>>();
    /** T34: a fixed-page loader that waits until fetch/XHR has been quiet for 200 ms (at most 2 s), so text an SPA renders after `load`
     *  is checked. T38: the DOM needs only 50 ms (it was 200 ms; ~12 s of B-regress static), and `staticSettle: false` skips the wait.
     *  Resolves to the HTTP status (0: no response). */
    const loader = (sb: SecureBrowser, page: Page) => {
      if (!sheetBodies.has(page)) {
        const m = new Map<string, { req: Request; body: string | Promise<string> }>();
        sheetBodies.set(page, m);
        const end = (req: Request, body: Promise<string>) => { const e = m.get(req.url()); if (e?.req === req) e.body = body; };
        page.on('request', (req) => { if (req.resourceType() === 'stylesheet') m.set(req.url(), { req, body: 'pending' }); });
        page.on('requestfinished', (req) => end(req, req.response().then((r) => r!.body()).then((b) => createHash('sha256').update(b).digest('base64'), () => 'unreadable')));
        page.on('requestfailed', (req) => end(req, Promise.resolve('failed')));
      }
      const ex = createExecutor(sb, page, { locales: cfg.locales, localeStrategy: cfg.localeStrategy, settle: cfg.staticSettle === false ? 'grace' : 'idle', domQuietMs: 50 });
      return async (url: string) => { const r = await ex.exec({ kind: 'navigate', url }, BLANK); if (!r.ok) throw new Error(r.error); return r.status ?? 0; };
    };
    const httpOk = (status: number) => status >= 200 && status < 300;
    const settle = async (page: Page) => {
      await installHelpers(page);
      await page.evaluate(async () => { await document.fonts.ready; await ((globalThis as any).__l10nChecks as InPageHelpers).waitForLayout(); });
    };
    /** E10: per locale and document shown (title + visible text, open shadow roots included, whitespace collapsed), the addresses that
     *  showed it, each with its configured path. One document at two different addresses of two different configured pages is the site's
     *  fallback page (outage, maintenance, a wall), not those pages. */
    const shown = new Map<string, { title: string; at: Map<string, string> }>();
    const identity = async (page: Page, locale: string, path: string): Promise<string | undefined> => {
      const { title, text } = await page.evaluate(() => {
        let text = '';
        const walk = (r: Node) => {
          const w = document.createTreeWalker(r, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
          for (let n = w.nextNode(); n; n = w.nextNode()) {
            if (n.nodeType !== Node.TEXT_NODE) { if ((n as Element).shadowRoot) walk((n as Element).shadowRoot!); }
            else if (!/^(SCRIPT|STYLE|NOSCRIPT)$/.test(n.parentElement?.tagName ?? '')) text += ` ${n.nodeValue}`;
          }
        };
        walk(document.documentElement);
        return { title: document.title, text: text.replace(/\s+/g, ' ').trim() };
      });
      if (!text) return undefined; // an empty shell is never taken for a fallback page
      const key = JSON.stringify([locale, createHash('sha256').update(`${title}\0${text}`).digest('base64')]);
      (shown.get(key) ?? shown.set(key, { title, at: new Map() }).get(key)!).at.set(page.url(), path);
      return key;
    };
    /** E10: why the page of `path` shown at `at` is the site's fallback page, or undefined. */
    const fallback = (key: string | undefined, at: string, path: string) => {
      const e = key === undefined ? undefined : shown.get(key);
      const others = e ? [...e.at].filter(([u, p]) => u !== at && p !== path).map(([u]) => u) : [];
      return others.length ? `the site showed the same page ("${e!.title}") at ${others.join(', ')}` : undefined;
    };
    const vpName = (v: { width: number; height: number }) => `${v.width}x${v.height}`;
    /** T75: the page's text (open shadow roots included), and ms since the loader's mutation clock (T20 init script) last moved.
     *  T80/T99: plus every attribute of each element and every stylesheet's rules, so a timer's style, attribute or stylesheet change
     *  is seen too (the checks restore them). */
    const pageText = (page: Page) => page.evaluate(() => {
      let text = '';
      const walk = (r: Node) => {
        const w = document.createTreeWalker(r, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
        for (let n = w.nextNode(); n; n = w.nextNode()) {
          if (n.nodeType === Node.TEXT_NODE) { text += n.nodeValue; continue; }
          const e = n as Element;
          for (const a of e.attributes) text += `\0${a.name}=${a.value}`;
          text += '\0';
          if (e.shadowRoot) { walk(e.shadowRoot); sheets(e.shadowRoot); }
        }
      };
      // T99: CSSOM edits (insertRule, rule.style) are not in the DOM: compare each sheet's rules, adopted sheets included.
      // T107: and its CSSOM media, and the rules of the sheets it @imports (the seen set stops import cycles).
      const seen = new Set<CSSStyleSheet>();
      const sheet = (s: CSSStyleSheet) => {
        if (seen.has(s)) return;
        seen.add(s);
        text += `\0${s.disabled}\0${s.media.mediaText}`;
        try {
          for (const c of s.cssRules) { text += c.cssText; if (c instanceof CSSImportRule && c.styleSheet) sheet(c.styleSheet); }
        } catch { /* cross-origin sheet: its <link> attributes stand in */ }
      };
      const sheets = (r: DocumentOrShadowRoot) => { for (const s of [...r.styleSheets, ...(r.adoptedStyleSheets ?? [])]) sheet(s); };
      walk(document.documentElement);
      sheets(document);
      return { text, since: performance.now() - ((window as any).__l10nLast ?? 0) };
    }).then(async (r) => {
      for (const [url, e] of sheetBodies.get(page) ?? []) r.text += `\0${url}\0${await e.body}`; // T143
      return r;
    });
    /** T75: wait (at most SETTLE.capMs) until the loader's mutation clock (T20 init script) has been quiet for SETTLE.quietMs. */
    const quiet = (page: Page) => page.evaluate(({ quietMs, capMs, pollMs }) => new Promise<void>((ok) => {
      const t0 = performance.now(), tick = () => { const now = performance.now(); if (now - ((window as any).__l10nLast ?? 0) >= quietMs || now - t0 >= capMs) ok(); else setTimeout(tick, pollMs); };
      tick();
    }), SETTLE).catch(() => {});

    /** Configured path → locale → snapshot of that fixed page (T17, T19); and each loaded URL's configured path. */
    const snapshots = new Map<string, Map<string, PageSnapshot>>();
    const pathOf = new Map<string, string>();
    /** T32: configured path → locale → element boxes, when layout-diff is selected. */
    const layouts = new Map<string, Map<string, Layout>>();
    /** The static detectors on one loaded page: page checks at every viewport, then the text checks on its snapshot (T19). */
    async function staticFindings(page: Page, locale: string, checks: string[], extra: { width: number; height: number }[], path: string, into = snapshots, boxes = layouts,
      recheck = cfg.staticSettle !== false): Promise<Finding[]> {
      const before = recheck && await pageText(page), t0 = Date.now();
      const out = await runChecksAtViewports(page, { application: cfg.application, locale, expectedLocale: locale, baselineLocale: cfg.baselineLocale,
        fallbackLocales: cfg.localeFallbacks?.[locale], checks, ...(literalText && { literalText }) }, extra);
      if (pluralIndex || SCAN.has('cross-locale-format')) {
        const snap = await discover(page, { locale });
        (into.get(path) ?? into.set(path, new Map()).get(path)!).set(locale, snap);
        if (pluralIndex) out.push(...pluralIndex.check({ application: cfg.application, locale, page: page.url(), texts: [...(snap.texts ?? []), ...(snap.inlineTexts ?? [])] }));
      }
      // At the main viewport: runChecksAtViewports has restored it.
      if (checks.includes('layout-diff')) (boxes.get(path) ?? boxes.set(path, new Map()).get(path)!).set(locale, await captureLayout(page));
      // T75: the 50 ms DOM settle (T38) can end before a timer writes text. Compare the text no sooner than SETTLE.quietMs after
      // the page's last mutation before the checks; if it changed (during the checks or that wait), wait for quiet and check the page once more (no loop).
      if (before !== false) {
        await new Promise((r) => setTimeout(r, Math.max(0, t0 + SETTLE.quietMs - before.since - Date.now())));
        if ((await pageText(page).catch(() => before)).text !== before.text) { await quiet(page); return staticFindings(page, locale, checks, extra, path, into, boxes, false); }
      }
      return out;
    }
    /** Findings judged against the baseline-locale page: their replay loads that page too. */
    const CROSS = /^(explorer\/locale-format|checks\/layout-diff)@/;
    /** T32: each target-locale fixed page's boxes against the baseline-locale page of the same route (as crossLocale). */
    const layoutDiff = (ls: Map<string, Map<string, Layout>>): Finding[] => {
      const out: Finding[] = [];
      for (const byLocale of ls.values()) {
        const base = byLocale.get(cfg.baselineLocale);
        if (!base) continue;
        for (const [locale, l] of byLocale) {
          if (locale === cfg.baselineLocale || routeKey(l.url, locale) !== routeKey(base.url, cfg.baselineLocale)) continue;
          out.push(...compareLayouts(base, l, { application: cfg.application, locale, sourceLocale: cfg.baselineLocale }));
        }
      }
      return out;
    };
    /** T17: each target-locale fixed page against the baseline-locale page of the same route, with the exploration comparator. */
    const crossLocale = (snaps: Map<string, Map<string, PageSnapshot>>, record: boolean, viewport?: string): Finding[] => {
      if (!SCAN.has('cross-locale-format')) return [];
      const out: Finding[] = [];
      for (const byLocale of snaps.values()) {
        const base = byLocale.get(cfg.baselineLocale);
        if (!base) continue;
        for (const [locale, snap] of byLocale) {
          // Same route only: a page that redirected somewhere else is not compared.
          if (locale === cfg.baselineLocale || routeKey(snap.url, locale) !== routeKey(base.url, cfg.baselineLocale)) continue;
          out.push(...observeLocaleFormats(snap, base, { application: cfg.application, baselineLocale: cfg.baselineLocale, fallbacks: cfg.localeFallbacks?.[locale], page: snap.url }));
          if (record) checkedScopes.add(scopeKey({ detector: 'explorer/locale-format', locale, page: snap.url, viewport }));
        }
      }
      return out;
    };

    const resourceFindings: Finding[] = [];
    if (resources) {
      say({ phase: 'resources', total: resources.files.length });
      const opts = { ...(resources.glossary && { glossary: resources.glossary }), ...(cfg.resources?.untranslatedAllowlist && { untranslatedAllowlist: cfg.resources.untranslatedAllowlist }), ...(cfg.resources?.bidiIsolation && { bidiIsolation: true }) };
      const ref = referenceFrom(resources.groups[0].base);
      for (const g of resources.groups) {
        resourceFindings.push(...validateResources({ base: g.base, targets: g.targets, application: cfg.application, options: g.reference ? { ...opts, reference: ref } : opts }));
        for (const f of [g.base, ...g.targets]) checkedScopes.add(scopeKey({ detector: 'resources/validate', locale: f.locale ?? 'und', page: f.path }));
      }
      if (SCAN.has('resource-consistency')) {
        resourceFindings.push(...checkConsistency({ groups: resources.groups, application: cfg.application }));
        for (const f of resources.files) checkedScopes.add(scopeKey({ detector: 'resources/consistency', locale: f.locale ?? 'und', page: f.path }));
      }
      // T16: source evidence. A resource finding has no rendered element, so it is never "reproduced"; it names the file and line.
      for (const f of resourceFindings) {
        const [ref] = f.sourceRefs;
        f.reproduction = [`Open ${f.page}${ref?.match(/:(\d+)$/) ? ` at line ${ref.match(/:(\d+)$/)![1]}` : ''}${f.element ? ` (key "${f.element}")` : ''}`];
        if (f.subcategory !== 'missing-key' || !f.element) continue;
        const g = resources.groups.find((x) => x.targets.some((t) => t.path === f.page && (t.locale ?? 'und') === f.locale));
        const t = g?.targets.find((x) => x.path === f.page && (x.locale ?? 'und') === f.locale);
        if (!g || !t || !g.base.entries.some((e) => e.key === f.element)) continue;
        const hint = missingKeyHint(g.base, t, f.element);
        f.evidence.push({ kind: 'file', summary: `insert "${f.element}" at ${f.page}:${hint.line}${hint.after ? `, after "${hint.after}"` : ''}`, data: { insertAt: `${f.page}:${hint.line}`, after: hint.after } });
        f.reproduction.push(`Add "${f.element}" at line ${hint.line}${hint.after ? ` after "${hint.after}"` : ''}`);
      }
    }

    // T33: AI review of the resource pairs. Failed or invalid answers are counted in coverage.aiReview, never findings.
    const aiFindings: Finding[] = [];
    if (llm && resources) {
      const r = await reviewTranslations({ client: createLlmClient(llm, { ...(input.ledger && { ledger: input.ledger }) }), model: llm.model, application: cfg.application, pairs: pairsFrom(resources.groups),
        ...(resources.glossary && { glossary: resources.glossary }), deterministic: resourceFindings, ...(input.signal && { signal: input.signal }) });
      aiFindings.push(...r.findings);
      coverage.aiReview = { model: r.model, promptVersion: r.promptVersion, pairs: r.pairs, reviewed: r.reviewed, failedRequests: r.failedRequests, ...r.usage, errors: r.errors };
      // Only a complete review re-checks its scopes (a baseline finding is "fixed" only then).
      if (r.reviewed === r.pairs) for (const f of resources.files) checkedScopes.add(scopeKey({ detector: 'linguistic-ai/review', locale: f.locale ?? 'und', page: f.path }));
      say({ phase: 'ai-review', done: r.reviewed, total: r.pairs, message: `aiReview ${r.reviewed}/${r.pairs} pair(s), ${r.usage.requests} request(s), ${r.failedRequests} failed, ${r.findings.length} finding(s), $${r.usage.costUsd.toFixed(4)}` });
    }

    const pageFindings: Finding[] = [];
    const explored: Finding[] = [];
    let chromium = '';
    /** T41: a finding measured in another engine keeps it in its viewport (so scope keys, baselines and reports keep engines apart), its fingerprint and its evidence. */
    const inEngine = (f: Finding, engine: string): Finding => ({ ...f, viewport: `${f.viewport ?? vpName(cfg.viewports[0])}@${engine}`,
      fingerprint: viewportFingerprint(f.fingerprint, `@${engine}`), reproduction: [`Use ${engine}`, ...f.reproduction],
      evidence: [...f.evidence, { kind: 'text', summary: `measured in ${engine}`, data: { engine } }] });

    // T16: every fixed-page finding is checked again in a fresh context (same locale, URL and viewport): reproduced when its
    // fingerprint reappears, else unconfirmed. A reproduced finding with an element gets its box and a masked crop.
    const replayStatic = async (engine: 'chromium' | 'firefox' | 'webkit', from: number) => { // T41: this engine's findings (from `from` on), in this engine
      const byPage = new Map<string, Finding[]>();
      for (const f of pageFindings.slice(from)) if (f.subcategory !== 'check-error' && /^https?:/.test(f.page ?? '')) {
        const k = JSON.stringify([f.locale, f.page]);
        byPage.set(k, [...(byPage.get(k) ?? []), f]);
      }
      const main = cfg.viewports[0];
      const done = new Map<Finding, Finding>();
      const sb = await launch(2 * byPage.size + 10, limitFor(byPage.size), 1000, engine);
      let unchecked = 0;
      say({ phase: 'static-replay', engine, total: byPage.size });
      try {
        const results: { fs: Finding[]; url: string; path: string | undefined; seen: Set<string>; error: string | undefined; key: string | undefined; at: string; when: string }[] = [];
        for (const [k, fs] of byPage) {
          input.signal?.throwIfAborted();
          const [locale, url] = JSON.parse(k) as [string, string];
          const path = pathOf.get(url);
          const seen = new Set<string>();
          let error: string | undefined, key: string | undefined, at = url, checked = false;
          const contexts: BrowserContext[] = [];
          const fresh = async (l: string) => { const c = await freshContext(sb, l); contexts.push(c); return c.newPage(); };
          const closeAll = () => Promise.all(contexts.map((c) => c.close().catch(() => {}))); // already closed with the browser at its time limit
          try {
            await inTime(closeAll, async () => {
              const page = await fresh(locale);
              await page.setViewportSize(main);
              const status = await loader(sb, page)(url);
              if (!httpOk(status)) throw new Error(`HTTP ${status || 'no response'}`);
              at = page.url();
              key = await identity(page, locale, path ?? url);
              const checks = [...new Set(fs.filter((f) => f.detector.startsWith('checks/')).map((f) => f.detector.slice('checks/'.length).split('@')[0]))];
              const extra = cfg.viewports.slice(1).filter((v) => fs.some((f) => f.viewport === vpName(v)));
              const snaps = new Map<string, Map<string, PageSnapshot>>(), boxes = new Map<string, Map<string, Layout>>();
              for (const g of await staticFindings(page, locale, checks, extra, path ?? '/', snaps, boxes)) seen.add(g.fingerprint);
              if (path && fs.some((f) => CROSS.test(f.detector))) {
                const bp = await fresh(cfg.baselineLocale);
                await bp.setViewportSize(main);
                if (httpOk(await loader(sb, bp)(urlFor(cfg.baselineLocale, path)))) {
                  snaps.get(path)?.set(cfg.baselineLocale, await discover(bp, { locale: cfg.baselineLocale }));
                  boxes.get(path)?.set(cfg.baselineLocale, await captureLayout(bp)); // skipped (args unevaluated) unless layout-diff ran
                }
                await bp.context().close();
                for (const g of [...crossLocale(snaps, false), ...layoutDiff(boxes)]) seen.add(g.fingerprint);
              }
              checked = true; // what is left is pictures
              let vp = main;
              for (const f of fs.filter((x) => seen.has(x.fingerprint))) {
                const v = cfg.viewports.find((x) => vpName(x) === f.viewport) ?? main;
                if (v !== vp) { await page.setViewportSize(v); await settle(page); vp = v; }
                await attachElementCrop(page, f, `${OUT}/screenshots`, cfg.maskSelectors);
              }
            });
          } catch (e) {
            if (!checked) error = (e as Error).message.split('\n')[0];
            if (!checked && sb.signal.aborted) unchecked++;
          } finally { await closeAll(); }
          results.push({ fs, url, path, seen, error, key, at, when: new Date().toISOString() });
        }
        if (unchecked) errors.push(`the time limit ended the re-check: ${unchecked} of ${byPage.size} page(s) with findings were not checked again`);
        for (const r of results) {
          const { fs, path, seen, when } = r;
          // E10: a fresh load that showed the site's fallback page (also seen at another address) reproduces nothing.
          const why = fallback(r.key, r.at, path ?? r.url);
          if (why) seen.clear();
          const error = why ?? r.error;
          for (const f of fs) {
            const ok = seen.has(f.fingerprint);
            f.reproduction = [`Open a new browser context with locale ${f.locale}`, ...(cfg.localeStrategy.kind === 'cookie' ? [`Set the cookie ${cfg.localeStrategy.name}=${f.locale}`] : []),
              `Set the viewport to ${f.viewport ?? vpName(main)}`, `Go to ${f.page}`,
              ...(CROSS.test(f.detector) && path ? [`Compare with ${urlFor(cfg.baselineLocale, path)} in ${cfg.baselineLocale}`] : []),
              ...(f.element && f.element !== 'html' ? [`Look at ${f.element}`] : [])];
            const v = { at: when, by: 'l10n-scan static replay', method: 'deterministic' as const, evidence: [{ kind: 'text' as const,
              summary: `re-checked in a fresh context: ${ok ? 'the finding reappeared' : `it did not reappear${error ? ` (${error})` : ''}`}` }] };
            const pending = transition(f, 'verification-pending');
            done.set(f, ok ? transition(pending, 'reproduced', { ...v, result: 'reproduced' }) : transition(pending, 'unconfirmed', { ...v, result: 'not-reproduced' }));
          }
        }
      } finally { await sb.close(); }
      for (let i = from; i < pageFindings.length; i++) pageFindings[i] = done.get(pageFindings[i]) ?? pageFindings[i];
      const replayed = [...done.values()];
      coverage[engine === 'chromium' ? 'staticReplay' : `staticReplay@${engine}`] = { findings: replayed.length, reproduced: replayed.filter((f) => f.status === 'reproduced').length,
        unconfirmed: replayed.filter((f) => f.status !== 'reproduced').map((f) => ({ detector: f.detector, locale: f.locale, page: f.page, element: f.element })) };
    };

    // Exploration, then a replay of each recorded trace in a fresh context: the procedure of scripts/run-exploration.ts.
    interface Rec { trace: Action[]; contextLocale: string; startUrl: string; requestedLocale?: string; baselineTrace?: Action[]; shortTrace?: Action[]; baselineShort?: Action[] }
    const exploreAndReplay = async (x: Exclude<ScanConfig['explore'], false>, engine: 'chromium' | 'firefox' = 'chromium'): Promise<Finding[]> => {
      // T44: another engine reports under explore@<engine>, with the CDP-only features it lacks (Chromium: unchanged keys).
      const cov: Record<string, unknown> = engine === 'chromium' ? coverage
        : (coverage[`explore@${engine}`] = { unavailable: ['popup-cdp', 'closed-shadow-root-cdp'] }) as Record<string, unknown>;
      const checks = x.checks ?? [...allChecks.map((c) => c.id), 'text-leak'];
      const hooks = { ...(literalText && { literalText }), ...(textChecks && { textChecks }) };
      const recs = new Map<string, Rec>();
      const traceOf = new WeakMap<PageSnapshot, Action[]>(), shortOf = new WeakMap<PageSnapshot, Action[]>();
      say({ phase: 'explore', engine, total: x.maxActions });
      const sb = await launch(2000, Math.max(limits.least, (x.deadlineMinutes + 1) * 60_000), 1000, engine); // explore() ends at its own deadline
      let run: Awaited<ReturnType<typeof explore>>;
      try {
        run = await explore({
          sb, startUrl: cfg.url, application: cfg.application, locales: cfg.locales, baselineLocale: cfg.baselineLocale, localeStrategy: cfg.localeStrategy,
          scope: cfg.scope, ...(storageState && { signedIn: true }), dataChangingAllowed: cfg.dataChangingAllowed, seed: x.seed, maxActions: x.maxActions, maxStates: x.maxStates,
          deadlineMs: x.deadlineMinutes * 60_000, artifactsDir: `${OUT}/screenshots`, maskSelectors: cfg.maskSelectors, localeVariants: x.localeVariants, settle: x.settle,
          ...(cfg.localeFallbacks && { localeFallbacks: cfg.localeFallbacks }), ...(x.allowlist && { allowlist: x.allowlist }), checks,
          ...(renderIndex && { resources: renderIndex }), ...hooks,
        }, {
          discover, createExecutor,
          observe: async (page, obs, ctx) => {
            if (!traceOf.has(obs.after)) { traceOf.set(obs.after, obs.trace); if (obs.shortTrace) shortOf.set(obs.after, obs.shortTrace); }
            const found = await observe(page, obs, ctx);
            // T15: keep the shortest path any observation of a finding offered.
            if (obs.shortTrace) for (const f of found) { const r = recs.get(f.fingerprint); if (r?.shortTrace && obs.shortTrace.length < r.shortTrace.length) r.shortTrace = obs.shortTrace; }
            for (const f of found) if (!recs.has(f.fingerprint)) {
              recs.set(f.fingerprint, { trace: obs.trace, contextLocale: ctx.contextLocale, startUrl: ctx.startUrl, ...(obs.requestedLocale && { requestedLocale: obs.requestedLocale }),
                ...(obs.baseline && { baselineTrace: traceOf.get(obs.baseline), baselineShort: shortOf.get(obs.baseline) }), ...(obs.shortTrace && { shortTrace: obs.shortTrace }) });
            }
            return found;
          },
        });
      } finally { await sb.close(); }
      for (const k of run.checkedScopes) checkedScopes.add(engine === 'chromium' ? k : `${k}|${vpName(cfg.viewports[0])}@${engine}`); // as inEngine tags the findings
      if (['error', 'browser-crashed', 'page-crashed', 'cancelled', 'session-lost'].includes(run.stopReason)) errors.push(`exploration${engine === 'chromium' ? '' : ` (${engine})`} stopped: ${run.stopReason}${run.error ? `: ${run.error}` : ''}`); // T36: signed out for good = a partly scanned site
      Object.assign(cov, { stopReason: run.stopReason, actions: run.coverage.actionsAttempted, actionBudget: x.maxActions, uniqueStates: run.coverage.uniqueStates,
        routeLocalePairs: run.coverage.routeLocalePairs, blockedRequests: run.blockedRequests.length,
        ...(run.coverage.sessionLost && { sessionLost: run.coverage.sessionLost }) }); // T36

      const label = (url: string, chosen?: string) => {
        try { const seg = new URL(url).pathname.split('/')[1]; if (cfg.locales.includes(seg)) return seg; } catch { /* about:blank */ }
        return chosen ?? cfg.baselineLocale;
      };
      const obsCtx = (rec: Rec) => ({ application: cfg.application, baselineLocale: cfg.baselineLocale, startUrl: rec.startUrl, contextLocale: rec.contextLocale, locales: cfg.locales,
        checks, ...(renderIndex && { resources: renderIndex }), ...hooks, ...(cfg.localeFallbacks && { localeFallbacks: cfg.localeFallbacks }), ...(x.allowlist && { allowlist: x.allowlist }) });
      async function walk<T>(sb: SecureBrowser, trace: Action[], locale: string, from: string,
        at: (page: Page, after: PageSnapshot, before: PageSnapshot | undefined, exec: ExecResult, chosen?: string) => Promise<T>): Promise<T> {
        const ctx = await sb.newContext({ locale });
        try {
          const page = await ctx.newPage();
          const ex = createExecutor(sb, page, { locales: cfg.locales, localeStrategy: cfg.localeStrategy, settle: x.settle }); // T34: replay waits as exploration did
          let chosen: string | undefined;
          const snap = () => discover(page, { locale: label(page.url(), chosen) });
          let exec = await ex.exec({ kind: 'navigate', url: from }, BLANK);
          let after = await snap(), before: PageSnapshot | undefined;
          for (const a of trace) {
            before = after;
            exec = await ex.exec(a, after);
            if (a.kind === 'switch-locale' && exec.ok) chosen = a.locale;
            after = await snap();
          }
          return await at(page, after, before, exec, chosen);
        } finally { await ctx.close(); }
      }
      const groups = new Map<string, { rec: Rec; fps: string[] }>();
      for (const f of run.findings) {
        const rec = recs.get(f.fingerprint)!;
        const k = JSON.stringify([rec.contextLocale, rec.startUrl, rec.requestedLocale ?? null, rec.trace, rec.baselineTrace ?? null, rec.shortTrace ?? null, rec.baselineShort ?? null]);
        (groups.get(k) ?? groups.set(k, { rec, fps: [] }).get(k)!).fps.push(f.fingerprint);
      }
      const replayed = new Map<string, ReplayOutcome>();
      const rb = await launch(20_000, limitFor(groups.size), 20_000, engine);
      say({ phase: 'explore-replay', engine, total: groups.size });
      const replayOnce = async (rec: Rec, trace: Action[], baselineTrace?: Action[]) => {
        const base = baselineTrace && await walk(rb, baselineTrace, rec.contextLocale, rec.startUrl, async (_p, s) => s);
        return walk(rb, trace, rec.contextLocale, rec.startUrl, async (page, after, before, exec, chosen) =>
          new Set((await observe(page, { after, before, action: trace.at(-1), exec, trace, chosenLocale: chosen, ...(base && { baseline: base }),
            ...(rec.requestedLocale && { requestedLocale: rec.requestedLocale }), newState: true }, obsCtx(rec))).map((f) => f.fingerprint)));
      };
      try {
        // T15: the shortest known path first, the full recorded trace for anything it does not reproduce.
        for (const { rec, fps } of groups.values()) {
          for (const [fp, o] of await replayShortFirst(fps, { short: rec.shortTrace, full: rec.trace },
            (trace, which) => replayOnce(rec, trace, which === 'short' ? rec.baselineShort ?? rec.baselineTrace : rec.baselineTrace))) replayed.set(fp, o);
        }
      } finally { await rb.close(); }
      const at = new Date().toISOString();
      const out = run.findings.map((f) => {
        const r = replayed.get(f.fingerprint)!;
        const v = { at, by: 'l10n-scan replay', method: 'deterministic' as const, evidence: [{ kind: 'text' as const, summary: `replayed ${r.steps} ${r.via === 'short' ? 'action(s) of the shortest known path' : 'recorded action(s)'} in a fresh context: fingerprint ${r.reproduced ? 'reappeared' : `did not reappear${r.error ? ` (${r.error})` : ''}`}`, data: { trace: recs.get(f.fingerprint) } }] };
        const pending = transition(f, 'verification-pending');
        return r.reproduced ? transition(pending, 'reproduced', { ...v, result: 'reproduced' }) : transition(pending, 'unconfirmed', { ...v, result: 'not-reproduced' });
      });
      cov.replay = { findings: out.length, reproduced: out.filter((f) => f.status === 'reproduced').length };
      return out;
    };

    try {
      for (const engine of cfg.browsers ?? ['chromium']) { // T41: the fixed pages and their replay, once per engine
        const from = pageFindings.length;
        /** The viewport a scope key gets in this engine (Chromium: unchanged). */
        const tag = (v?: string) => (engine === 'chromium' ? v : `${v ?? vpName(cfg.viewports[0])}@${engine}`);
        snapshots.clear();
        layouts.clear();
        shown.clear();
        say({ phase: 'static', engine, done: 0, total: cfg.locales.length * cfg.pages.length, message: `launching browser${engine === 'chromium' ? '' : ` (${engine})`}` });
        const checks = cfg.locales.length * cfg.pages.length;
        const sb = await launch(checks + 10, limitFor(checks), 1000, engine);
        if (engine === 'chromium') chromium = sb.browserVersion;
        if (cfg.browsers) coverage.browsers = { ...(coverage.browsers as object), [engine]: sb.browserVersion };
        // T45: WebKit's own DNS lookups cannot be verified (SECURITY_REVIEW §13); the user accepted that, and the report says so.
        if (engine === 'webkit') coverage.acceptedRisks = ['webkit-dns-unverified'];
        if (engine !== 'chromium') coverage[`unavailable@${engine}`] = ['closed-shadow-root-cdp']; // T44: the fixed pages get no closed-shadow-root report
        let done = 0;
        try {
          for (const locale of cfg.locales) {
            const context = await sb.newContext({ locale });
            if (cfg.localeStrategy.kind === 'cookie') await context.addCookies([{ name: cfg.localeStrategy.name, value: locale, url: origin }]);
            const open = async () => { const page = await context.newPage(); await page.setViewportSize(cfg.viewports[0]); return page; };
            let page = await open(), load = loader(sb, page);
            // E10: a locale's pages are kept once all are loaded, so a page whose document another address also showed is dropped.
            const loaded: { url: string; at: string; key: string | undefined; path: string; findings: Finding[]; scopes: string[] }[] = [];
            try {
              for (const p of cfg.pages) {
                input.signal?.throwIfAborted();
                const url = urlFor(locale, p);
                try {
                  if (page.isClosed()) { page = await open(); load = loader(sb, page); } // the page before this one ran out of time
                  let status = 0, at = '', key: string | undefined, findings: Finding[] = [];
                  await inTime(() => page.close(), async () => {
                    status = await load(url);
                    if (!httpOk(status)) return;
                    at = page.url();
                    key = await identity(page, locale, p);
                    findings = await staticFindings(page, locale, STATIC_CHECKS, cfg.viewports.slice(1), p);
                  });
                  if (!httpOk(status)) { errors.push(`${url}: HTTP ${status || 'no response'}`); continue; }
                  const scopes = pluralIndex ? [scopeKey({ detector: 'resources/plural-render', locale, page: page.url(), viewport: tag() })] : [];
                  for (const id of STATIC_CHECKS) {
                    scopes.push(scopeKey({ detector: `checks/${id}`, locale, page: page.url(), viewport: tag() }));
                    if (VIEWPORT_SENSITIVE.includes(id)) for (const v of cfg.viewports.slice(1)) scopes.push(scopeKey({ detector: `checks/${id}`, locale, page: page.url(), viewport: tag(`${v.width}x${v.height}`) }));
                  }
                  loaded.push({ url, at, key, path: p, findings, scopes });
                  pathOf.set(page.url(), p);
                } catch (e) { errors.push(`${url}: ${(e as Error).message.split('\n')[0]}`); snapshots.get(p)?.delete(locale); layouts.get(p)?.delete(locale); }
                finally { say({ phase: 'static', engine, locale, page: url, done: ++done, total: cfg.locales.length * cfg.pages.length }); }
              }
            } finally {
              for (const l of loaded) {
                const why = fallback(l.key, l.at, l.path);
                if (why) { errors.push(`${l.url}: ${why}, not this page, so it was not checked`); snapshots.get(l.path)?.delete(locale); layouts.get(l.path)?.delete(locale); continue; }
                pageFindings.push(...l.findings);
                for (const s of l.scopes) checkedScopes.add(s);
                coverage.pages = (coverage.pages as number) + 1;
              }
            }
            await context.close();
          }
        } finally { await sb.close(); }
        pageFindings.push(...crossLocale(snapshots, true, tag()), ...layoutDiff(layouts));
        if (SCAN.has('static-replay')) await replayStatic(engine, from);
        if (engine !== 'chromium') for (let i = from; i < pageFindings.length; i++) pageFindings[i] = inEngine(pageFindings[i], engine);
      }
      // T44: exploration and its replay, once per engine; T45: WebKit is for the fixed pages only.
      if (exploreCfg) for (const engine of (cfg.browsers ?? ['chromium']).filter((e) => e !== 'webkit')) {
        const found = await exploreAndReplay(exploreCfg, engine);
        explored.push(...(engine === 'chromium' ? found : found.map((f) => inEngine(f, engine))));
      }
    } catch (e) { errors.push(`scan failed: ${(e as Error).message.split('\n')[0]}`); }
    input.signal?.throwIfAborted(); // aborted: no report, no history row (every browser is closed by now)

    // ---- 3. Verdict, baseline, report. ----
    say({ phase: 'report' });
    const seen = new Set<string>();
    const findings = [...resourceFindings, ...aiFindings, ...pageFindings, ...explored].filter((f) => !seen.has(f.fingerprint) && !!seen.add(f.fingerprint));
    for (const f of findings) if (f.subcategory === 'check-error') errors.push(`${f.detector} did not run on ${f.page}: ${f.description}`);
    // Baseline pages and scope keys use the canonical page (origin, volatile query of static checks), as the fingerprints do.
    const canonScope = (k: string) => {
      const [d, l, ...rest] = k.split('|');
      const vp = rest.length > 1 && /^\d+x\d+$/.test(rest.at(-1)!) ? rest.pop() : undefined;
      return [d, l, canonicalPage(rest.join('|'), d), ...(vp ? [vp] : [])].join('|');
    };
    const covered = new Set([...checkedScopes].map(canonScope));
    const policy = { failOn: cfg.failOn, minConfidence: cfg.minConfidence };
    const comparison = compare(findings, policy, baseline, covered);
    const update = !!input.updateBaseline && !errors.length;
    const code = update ? 0 : exitCode(errors, comparison.triage.values());
    if (input.updateBaseline && errors.length) errors.push('baseline not updated: the scan did not complete');

    await ownerOnlyDir(OUT);
    const report = buildReport({
      findings, comparison, policy, exitCode: code, checkedScopes, outDir: OUT,
      ...((input.baselinePath || input.baseline || input.updateBaseline) && { baseline: { path: input.baselinePath ? posix(relative(process.cwd(), resolve(input.baselinePath))) : '(in memory)', updated: update } }),
      scan: { target: cfg.url, startedAt, endedAt: new Date().toISOString(), config: { ...cfg }, environment: env ? { ...env, chromium } : {}, coverage, errors },
    });
    const history = input.history && recordRun(input.history, { id: `${cfg.application}@${startedAt}`, application: cfg.application, startedAt, finishedAt: new Date().toISOString(),
      status: errors.length ? 'failed' : 'completed' }, findings.map((f) => ({ ...f, page: canonicalPage(f.page, f.detector) })), // stored canonical, as in the baseline, so the next run's origin still matches
      (k) => covered.has(canonScope(k))).summary; // same canonical scopes as the baseline comparison: fixed only if this run re-checked its scope
    return {
      report, exitCode: code as 0 | 1 | 2,
      ...(update && { baseline: createBaseline(findings, { target: cfg.url, canonicalOrigin: pageOrigin, volatileQueryParams: cfg.volatileQueryParams }, canonicalPage) }),
      ...(history && { history }),
    };
  }
}
