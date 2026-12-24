// Secure browser launcher: all traffic forced through the egress proxy, plus scheme/scope guard,
// budgets and cancellation. Chromium by default; Firefox (T41) and WebKit (T45) opt-in, both checked in engines.test.ts.
import { spawn } from 'node:child_process';
import { chromium, firefox, webkit, type Browser, type BrowserContext, type BrowserContextOptions, type LaunchOptions, type Page, type Response } from 'playwright';
import { startEgressProxy, type EgressProxyOptions, type ProxyDecision, type ProxyStats } from './egress-proxy.ts';
import { parseScope, type Scope } from './scope.ts';

export class NavigationBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NavigationBlockedError';
  }
}

export class ScanLimitError extends Error {
  reason: 'pages' | 'actions' | 'aborted';
  constructor(reason: 'pages' | 'actions' | 'aborted', message: string) {
    super(message);
    this.name = 'ScanLimitError';
    this.reason = reason;
  }
}

/** The browser process disconnected without close(): crashed, killed or lost its pipe. The signal's abort reason. */
export class BrowserCrashedError extends Error {
  constructor(message = 'Chromium disconnected (crashed or killed)') {
    super(message);
    this.name = 'BrowserCrashedError';
  }
}

export interface SecureBrowserOptions extends EgressProxyOptions {
  /** Origins goto() and main-frame navigations may go to; each must be inside `scope`. Unset = any in-scope http(s) origin. */
  allowedOrigins?: string[];
  /** Overall scan deadline; the browser is closed when it passes. Default 10 min. */
  deadlineMs?: number;
  signal?: AbortSignal;
  /** Max goto() calls. Default 100. */
  maxPages?: number;
  /** Max action() calls. Default 1000. */
  maxActions?: number;
  navigationTimeoutMs?: number;
  actionTimeoutMs?: number;
  /** Diagnostics only (off by default): write a Chromium netlog (default capture mode: URLs, no cookies or bodies) here. */
  netLogPath?: string;
  /** T41: browser engine. Default chromium. */
  engine?: 'chromium' | 'firefox' | 'webkit';
}

export interface SecureContextOptions {
  locale?: string;
  timezoneId?: string;
  storageState?: BrowserContextOptions['storageState'];
}

export interface SecureBrowser {
  /** The only supported way to get a context: route guard, no service workers, no downloads, timeouts. */
  newContext(opts?: SecureContextOptions): Promise<BrowserContext>;
  /** safeGoto + page budget. */
  goto(page: Page, url: string): Promise<Response | null>;
  /** Runs one counted browser action (click, fill, ...) under the action budget. A main-frame navigation it causes
   *  counts against the page budget and its final URL is re-checked like goto(). */
  action<T>(fn: () => Promise<T>): Promise<T>;
  proxyLog: ProxyDecision[];
  proxyStats: ProxyStats;
  /** http://127.0.0.1:port of this scan's egress proxy. */
  proxyUrl: string;
  /** Chromium version string, e.g. "142.0.7444.0". */
  browserVersion: string;
  /** Aborts on close(), the deadline, the caller's signal, or a browser crash (reason: BrowserCrashedError). */
  signal: AbortSignal;
  close(): Promise<void>;
}

function checkUrl(url: string, allowedOrigins?: readonly string[], scope?: Scope): URL {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new NavigationBlockedError(`Invalid URL: ${url}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new NavigationBlockedError(`Scheme not allowed: ${u.protocol}`);
  if (allowedOrigins && !allowedOrigins.some((o) => new URL(o).origin === u.origin)) {
    throw new NavigationBlockedError(`Origin out of scope: ${u.origin}`);
  }
  if (scope && !scope.allows(u.host)) throw new NavigationBlockedError(`Host out of scope: ${u.hostname}`);
  return u;
}

/**
 * T82 init script: remembers each closed shadow root (host -> root, a WeakMap at globalThis[Symbol.for('l10n.closedShadowRoots')])
 * so the checks can enter it. attachShadow keeps its this, arguments, return value and errors; host.shadowRoot stays null.
 * Declarative closed roots (<template shadowrootmode="closed">) skip attachShadow; the checks add them over CDP (T98, Chromium only).
 * T130: in every engine, a declarative closed root is also recorded when its custom element reads it through
 * ElementInternals.shadowRoot (the standard way a component reaches its own declarative closed root).
 * shortcut: Firefox and WebKit have no other way to reach a declarative closed root (the parser attaches it without any
 * script hook, and Juggler exposes no closed-root read), so other declarative closed roots there are not checked; T139 reports
 * those in a document's response HTML as not checked (not those a script adds, e.g. setHTMLUnsafe or srcdoc).
 */
export function trackClosedShadowRoots(): void {
  const roots = new WeakMap<Element, ShadowRoot>(), attach = Element.prototype.attachShadow;
  Object.defineProperty(globalThis, Symbol.for('l10n.closedShadowRoots'), { value: roots });
  Element.prototype.attachShadow = function attachShadow(this: Element, init: ShadowRootInit) {
    const r = attach.apply(this, arguments as unknown as [ShadowRootInit]); // every argument, as given
    if (r.mode === 'closed') roots.set(this, r);
    return r;
  };
  const d = Object.getOwnPropertyDescriptor(ElementInternals.prototype, 'shadowRoot')!, get = d.get!;
  Object.defineProperty(ElementInternals.prototype, 'shadowRoot', { ...d, get: Object.getOwnPropertyDescriptor({
    get shadowRoot() { const r = get.call(this) as ShadowRoot | null; if (r?.mode === 'closed') roots.set(r.host, r); return r; } }, 'shadowRoot')!.get });
}

/** Navigates only to http(s) URLs, and only to allowedOrigins when given. */
export async function safeGoto(page: Page, url: string, allowedOrigins?: string[]): Promise<Response | null> {
  return page.goto(checkUrl(url, allowedOrigins).href);
}

/** Chromium launch options used by launchSecureBrowser (exported so tests can add a netlog). */
export function secureLaunchOptions(proxyUrl: string): LaunchOptions {
  return {
    headless: true,
    chromiumSandbox: true,
    // '<-loopback>' removes Chromium's implicit "localhost goes direct" rule, so loopback is proxied too.
    proxy: { server: proxyUrl, bypass: '<-loopback>' },
    args: [
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--disable-quic',
      '--disable-extensions',
      // Chromium itself resolves no name (the proxy, an IP literal, is the only exception): no DNS leak via
      // prefetch, preconnect, WebRTC, DoH bootstrap or network-quality lookups.
      `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE ${new URL(proxyUrl).hostname}`,
      // T21: Chromium keeps only the LAST copy of a switch, so these repeat Playwright 1.65's own headless values
      // (drift test: browser-hardening.test.ts). hyperlinkAuditingEnabled=false: no <a ping> POSTs.
      '--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4,hyperlinkAuditingEnabled=false',
      // T21: Playwright's list plus Reporting and NetworkErrorLogging: no Reporting API or NEL uploads.
      '--disable-features=AvoidUnnecessaryBeforeUnloadCheckSync,DestroyProfileOnBrowserClose,HttpsUpgrades,HttpsFirstBalancedModeAutoEnable,'
        + 'LensOverlay,MediaRouter,PaintHolding,ThirdPartyStoragePartitioning,AvoidCorsURLLoaderRestartOnRedirect,TcpPortRandomizationWin,'
        + 'OptimizationHints,NetworkTimeServiceQuerying,AimEnabled,PreconnectToSearch,msForceBrowserSignIn,msEdgeUpdateLaunchServicesPreferredVersion,'
        + 'Reporting,NetworkErrorLogging',
    ],
  };
}

/** T41: Firefox launch options. The proxy is the same; these prefs stand in for the Chromium switches above (each checked in
 *  engines.test.ts with a pref-off control where one is observable). */
/** T48: platforms where WebKit's web process is verified to run in an OS sandbox. Empty: WebKit is refused everywhere. */
export const WEBKIT_SANDBOXED: readonly NodeJS.Platform[] = [];

export function secureFirefoxOptions(proxyUrl: string): LaunchOptions {
  return {
    headless: true,
    // T48: an inherited MOZ_DISABLE_*_SANDBOX (or other MOZ_*SANDBOX* override) would silently weaken Firefox's process sandboxes.
    env: Object.fromEntries(Object.entries(process.env).filter(([k, v]) => v !== undefined && !/^MOZ_.*SANDBOX/i.test(k))) as Record<string, string>,
    proxy: { server: proxyUrl, bypass: '<-loopback>' },
    firefoxUserPrefs: {
      'network.proxy.allow_hijacking_localhost': true, // loopback goes through the proxy too (Playwright's default; pinned)
      'network.proxy.failover_direct': false, // never fall back to a direct connection when the proxy refuses or fails
      'media.peerconnection.enabled': false, // no WebRTC: ICE/STUN UDP would bypass the proxy
      'network.webtransport.enabled': false, // no WebTransport (QUIC over UDP)
      'network.http.http3.enable': false, // no QUIC
      // Firefox resolves no name itself: no DNS prefetch, predictor, speculative connects or DoH.
      'network.dns.disablePrefetch': true,
      'network.dns.disablePrefetchFromHTTPS': true,
      'network.predictor.enabled': false,
      'network.prefetch-next': false,
      'network.http.speculative-parallel-limit': 0,
      'network.trr.mode': 5,
      'browser.send_pings': false, // no <a ping> POSTs
      'dom.reporting.enabled': false, // no Reporting API uploads
      'dom.reporting.header.enabled': false,
    },
  };
}

/** T45: WebKit has no pref or switch for any of this; only the proxy setting. Its own DNS lookups (prefetch) cannot be verified:
 *  an accepted risk (SECURITY_REVIEW §13). A build with WebRTC or WebTransport is refused at launch (udpApis). */
export function secureWebkitOptions(proxyUrl: string): LaunchOptions {
  return { headless: true, proxy: { server: proxyUrl, bypass: '<-loopback>' } };
}

/** T45: the UDP-capable APIs (WebRTC, WebTransport) a browser exposes, read in a secure context the route serves (no network). */
export async function udpApis(browser: Browser): Promise<string[]> {
  const ctx = await browser.newContext();
  try {
    await ctx.route('**/*', (r) => r.fulfill({ contentType: 'text/html', body: '<!doctype html>' }));
    const p = await ctx.newPage();
    await p.goto('http://127.0.0.1/');
    // Not a secure context would hide [SecureContext] APIs such as WebTransport, so it counts as a finding (fail closed).
    return await p.evaluate(() => [...(isSecureContext ? [] : ['(no secure context)']),
      ...['RTCPeerConnection', 'webkitRTCPeerConnection', 'WebTransport'].filter((a) => a in globalThis)]);
  } finally {
    await ctx.close();
  }
}

/** Frozen copy of an optional string-array option, so later mutation by the caller has no effect. */
function frozenStrings(v: unknown, name: string): string[] | undefined {
  const a: unknown[] | undefined = Array.isArray(v) ? [...v] : undefined;
  if (v !== undefined && !a?.every((x) => typeof x === 'string')) throw new Error(`${name} must be an array of strings`);
  return a && (Object.freeze(a) as string[]);
}

const CLOSE_GRACE_MS = 1000;

async function browserPid(browser: Browser): Promise<number | undefined> {
  const cdp = await browser.newBrowserCDPSession().catch(() => undefined);
  const r = await cdp?.send('SystemInfo.getProcessInfo').catch(() => undefined) as { processInfo: { type: string; id: number }[] } | undefined;
  await cdp?.detach().catch(() => {});
  return r?.processInfo.find((p) => p.type === 'browser')?.id;
}

function killTree(pid: number) {
  try {
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => {});
    else process.kill(-pid, 'SIGKILL'); // Playwright starts the browser detached: its process group id is its pid
  } catch { /* already gone */ }
}

export async function launchSecureBrowser(input: SecureBrowserOptions): Promise<SecureBrowser> {
  // One read of every option (getters run once); the guard and the proxy get the same frozen scope/allowPrivate/allowedPorts.
  const opts: SecureBrowserOptions = { ...input };
  opts.scope = frozenStrings(opts.scope, 'scope')!;
  opts.allowPrivate = frozenStrings(opts.allowPrivate, 'allowPrivate');
  opts.allowedOrigins = frozenStrings(opts.allowedOrigins, 'allowedOrigins');
  if (Array.isArray(opts.allowedPorts)) opts.allowedPorts = Object.freeze([...opts.allowedPorts]) as number[];
  // Validated before any await: an invalid scope never starts the proxy or Chromium.
  const scope = parseScope(opts.scope);
  for (const o of opts.allowedOrigins ?? []) {
    if (!scope.allows(new URL(o).host)) throw new Error(`allowedOrigins entry ${o} is outside scope`);
  }
  const engine = opts.engine ?? 'chromium';
  if (engine !== 'chromium' && engine !== 'firefox' && engine !== 'webkit') throw new Error(`engine must be chromium, firefox or webkit, got ${JSON.stringify(engine)}`);
  if (engine !== 'chromium' && opts.netLogPath) throw new Error('netLogPath is Chromium only');
  // T48 (user decision, prompt 57): WebKit runs only where its web process is shown to be OS-sandboxed. The Windows build
  // measured medium integrity and no restricted token (sandbox-engines.test.ts); no platform is verified yet.
  if (engine === 'webkit' && !WEBKIT_SANDBOXED.includes(process.platform)) throw new Error(`engine webkit is refused on this platform: its web process has no verified OS sandbox (${process.platform})`);
  const proxy = await startEgressProxy(opts);
  let browser: Browser;
  try {
    if (engine === 'firefox') browser = await firefox.launch(secureFirefoxOptions(proxy.url));
    else if (engine === 'webkit') {
      browser = await webkit.launch(secureWebkitOptions(proxy.url));
      // T45: WebKit offers no switch for WebRTC (ICE/STUN UDP bypasses the proxy); a build that has it (Linux may) is refused.
      const apis = await udpApis(browser).catch((e: Error) => [`(check failed: ${e.message.split('\n')[0]})`]);
      if (apis.length) {
        await browser.close().catch(() => {});
        throw new Error(`engine webkit is refused on this platform: this WebKit build exposes ${apis.join(', ')} and has no switch to turn it off (UDP would bypass the proxy)`);
      }
    } else {
      const o = secureLaunchOptions(proxy.url);
      if (opts.netLogPath) o.args!.push(`--log-net-log=${opts.netLogPath}`);
      browser = await chromium.launch(o);
    }
  } catch (e) {
    await proxy.close();
    throw e;
  }

  let closing: Promise<void> | undefined;
  // A disconnect we did not ask for is a crash: abort the scan, which closes the proxy (once) and fails every later call.
  const crash = new AbortController();
  browser.on('disconnected', () => { if (!closing) crash.abort(new BrowserCrashedError()); });
  if (!browser.isConnected()) crash.abort(new BrowserCrashedError('Chromium disconnected during launch'));
  const signal = AbortSignal.any([AbortSignal.timeout(opts.deadlineMs ?? 600_000), crash.signal, ...(opts.signal ? [opts.signal] : [])]);
  // T129: under load Chromium's GPU and network processes took 10-12 s to exit after the disconnect (Playwright kills only
  // after 30 s), so a close still running after CLOSE_GRACE_MS kills the browser's tree. Not with a netlog: it is finished on exit.
  // shortcut: Chromium only (the pid comes from CDP); find Firefox/WebKit's pid if their close is ever seen to hang.
  // shortcut: if the browser has exited but Playwright's cleanup still runs, a reused pid could be killed; use pidfds/job objects if seen.
  const pid = engine === 'chromium' && !opts.netLogPath ? await browserPid(browser) : undefined;
  const close = () => (closing ??= (async () => {
    const timer = pid ? setTimeout(() => killTree(pid), CLOSE_GRACE_MS) : undefined;
    await browser.close().catch(() => {});
    clearTimeout(timer);
    await proxy.close();
  })());
  signal.addEventListener('abort', () => void close(), { once: true });
  if (signal.aborted) void close();

  const maxPages = opts.maxPages ?? 100;
  const maxActions = opts.maxActions ?? 1000;
  let pages = 0;
  let actions = 0;
  const running = new Set<Page[]>(); // one list per running action(): main-frame navigations seen meanwhile
  const checkAlive = () => {
    if (signal.aborted || closing) throw new ScanLimitError('aborted', 'Scan aborted or deadline exceeded');
  };

  return {
    proxyLog: proxy.log,
    proxyStats: proxy.stats,
    proxyUrl: proxy.url,
    browserVersion: browser.version(),
    signal,
    close,
    async newContext(c = {}) {
      checkAlive();
      const ctx = await browser.newContext({
        locale: c.locale,
        timezoneId: c.timezoneId,
        storageState: c.storageState,
        serviceWorkers: 'block',
        acceptDownloads: false,
      });
      ctx.setDefaultNavigationTimeout(opts.navigationTimeoutMs ?? 30_000);
      ctx.setDefaultTimeout(opts.actionTimeoutMs ?? 10_000);
      ctx.on('page', (p) => p.on('framenavigated', (f) => { if (f === p.mainFrame()) for (const r of running) r.push(p); }));
      await ctx.addInitScript(trackClosedShadowRoots);
      // T139: outside Chromium the checks find unread declarative closed roots in each frame's own document response (read from the
      // browser, no new request), so the response is kept on its Frame.
      if (engine !== 'chromium') ctx.on('response', (r) => { try { if (r.request().isNavigationRequest()) (r.frame() as any)[Symbol.for('l10n.documentResponse')] = r; } catch {} });
      // First layer only (sees URLs, not IPs; not called for redirect hops). The proxy is the real boundary.
      // E9: with resourceHosts 'any-public' the proxy no longer checks `scope`, so sub-frame documents are checked here too.
      // shortcut: a redirect hop is not seen here, so an in-scope frame URL that 302s to a public host still loads that document
      // (cross-origin frames are not entered by the checks; goto()/action() refuse such a main frame); intercept redirects if it matters.
      const subFrames = opts.resourceHosts === 'any-public';
      await ctx.route('**/*', (route) => {
        const req = route.request();
        const u = new URL(req.url());
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return route.abort('blockedbyclient');
        if (req.isNavigationRequest()) {
          let sub = false;
          try { sub = !!req.frame().parentFrame(); } catch {} // a popup's first navigation has no frame yet: it is a main frame
          try {
            if (!sub) checkUrl(u.href, opts.allowedOrigins, scope);
            else if (subFrames) checkUrl(u.href, undefined, scope);
          } catch {
            return route.abort('blockedbyclient');
          }
        }
        return route.continue();
      });
      return ctx;
    },
    async goto(page, url) {
      checkAlive();
      if (++pages > maxPages) throw new ScanLimitError('pages', `Page budget of ${maxPages} exceeded`);
      const res = await page.goto(checkUrl(url, opts.allowedOrigins, scope).href);
      // The context route is not called for redirect hops: refuse a page that a redirect took out of scope.
      checkUrl(page.url(), opts.allowedOrigins, scope);
      return res;
    },
    async action<T>(fn: () => Promise<T>): Promise<T> {
      checkAlive();
      if (++actions > maxActions) throw new ScanLimitError('actions', `Action budget of ${maxActions} exceeded`);
      const navs: Page[] = [];
      running.add(navs);
      let result: T;
      try {
        result = await fn();
      } finally {
        running.delete(navs);
      }
      // A click that navigated is a page load: same budget and the same final-URL check as goto().
      if (navs.length && (pages += navs.length) > maxPages) throw new ScanLimitError('pages', `Page budget of ${maxPages} exceeded`);
      for (const p of new Set(navs)) if (!p.isClosed()) checkUrl(p.url(), opts.allowedOrigins, scope);
      return result;
    },
  };
}
