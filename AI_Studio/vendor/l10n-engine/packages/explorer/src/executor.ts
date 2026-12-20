// Runs one Action in the browser. Navigation goes through SecureBrowser.goto; every other browser action runs inside
// SecureBrowser.action, which counts click navigations as pages and re-checks the main-frame URL afterwards.
import type { Frame, Locator, Page, Request, Response } from 'playwright';
import { NavigationBlockedError, ScanLimitError, type SecureBrowser } from '@l10n/browser';
import type { Action } from './actions.ts';
import type { PageSnapshot, UiElement } from './state.ts';

export type LocaleStrategy =
  | { kind: 'path' } | { kind: 'query'; param: string } | { kind: 'cookie'; name: string } | { kind: 'selector' } | { kind: 'context' };

export interface ExecResult {
  ok: boolean;
  /** Main-frame URL changed or the document was reloaded. */
  navigated: boolean;
  url: string;
  /** HTTP status of the last main-frame response during the action, when there was one. */
  status?: number;
  denied?: string;
  error?: string;
  /** selector → value of the form's fields before a fill, or of every fillable field before a reload/locale switch. Sensitive values redacted. */
  valuesBefore?: Record<string, string>;
  /** "type: message" of each dialog seen (all dismissed). */
  dialogs?: string[];
  /** URLs of popups opened by the action (all closed). */
  popups?: string[];
  /** How a locale switch happened: the explorer rewrote the URL or set a cookie, or the app's own language control was used. */
  localeSwitchBy?: 'url' | 'cookie' | 'app-control';
  /** Accept-Language header the browser sent with a `navigate` (locale-negotiation evidence). */
  acceptLanguage?: string;
  /** Phase 4 telemetry: ms spent in the post-action grace and the T20 idle wait (not part of any finding). */
  settleMs?: number;
}

/** Additive snapshot field written by discovery.ts. */
type Snap = PageSnapshot & { localeLinks?: { selector: string; locale: string; href?: string }[] };

export interface ExecutorOptions {
  locales: string[]; localeStrategy: LocaleStrategy; signal?: AbortSignal; timeoutMs?: number;
  /** Phase 4 T20: 'idle' also waits, after every action, until the DOM and fetch/XHR have been quiet for SETTLE.quietMs (hard cap SETTLE.capMs). */
  settle?: 'grace' | 'idle';
  /** T38: the DOM part of the 'idle' window (default SETTLE.quietMs); fetch/XHR must still be quiet for SETTLE.quietMs. */
  domQuietMs?: number;
}

/** Phase 4 T20 settle window; the cap bounds pages that never go quiet (animations, polling). */
export const SETTLE = { quietMs: 200, capMs: 2000, pollMs: 25 };

const FILLABLE = new Set(['input', 'textarea', 'select']);
const SENSITIVE_AUTOCOMPLETE = /(^|\s)(cc-[a-z-]+|current-password|new-password|one-time-code)(\s|$)/i;
const GRACE_MS = 100;
export const REDACTED = '[redacted]';

/** Runs in the page (init script and idle poll): starts the document's mutation clock once, returns ms since the last mutation. */
function quietFor(): number {
  const w = window as unknown as { __l10nLast?: number };
  if (w.__l10nLast === undefined) {
    w.__l10nLast = performance.now();
    new MutationObserver(() => { w.__l10nLast = performance.now(); }).observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
  }
  return performance.now() - w.__l10nLast;
}

/** Runs in the page: requestSubmit() the element's form; true when a top-level navigation will follow (submit event not
 *  cancelled, form targets this window). The navigation itself starts in a later task, possibly after the settle grace. */
function submitNavigates(n: any): boolean {
  const f = n.form ?? n.closest('form');
  let ev: Event | undefined;
  const seen = (x: Event) => { if (x.target === f) ev = x; };
  addEventListener('submit', seen, true);
  try { f.requestSubmit(); } finally { removeEventListener('submit', seen, true); }
  try {
    const target = f.getAttribute('target') || document.querySelector('base[target]')?.getAttribute('target') || '';
    return !!ev && !ev.defaultPrevented && window === top && /^(_self|_top|_parent)?$/i.test(target) && f.method !== 'dialog' && !/^javascript:/i.test(f.action);
  } catch { return false; } // a page that shadows form properties: grace only
}

const sameLocale = (a: string, b: string) => a.toLowerCase().replace('_', '-') === b.toLowerCase().replace('_', '-');

export function createExecutor(sb: SecureBrowser, page: Page, opts: ExecutorOptions) {
  const timeout = opts.timeoutMs ?? 5000;
  let dialogs: string[] = [];
  let popups: string[] = [];
  // T44: Firefox runs beforeunload on page.goto (Chromium does not), and dismissing it cancels the goto until its timeout: leave.
  const leave = page.context().browser()?.browserType().name() === 'firefox';
  let navCancelled = () => {}; // T145: a dismissed beforeunload cancels the pending navigation, so nothing will start
  page.on('dialog', (d) => {
    dialogs.push(`${d.type()}: ${d.message()}`);
    if (leave && d.type() === 'beforeunload') d.accept().catch(() => {});
    else { d.dismiss().catch(() => {}); if (d.type() === 'beforeunload') navCancelled(); }
  });
  let closing: Promise<unknown>[] = [];
  let opened = 0; // windows the current action asked for (CDP Page.windowOpen)
  let popupWake = () => {};
  page.on('popup', (p) => { popups.push(p.url()); closing.push(p.close().catch(() => {})); popupWake(); });
  // Page.windowOpen fires on the opener (window.open, target=_blank link or form, noopener too) before Playwright's
  // 'popup', which waits for the new target to initialise; settle() uses it to wait for that popup. No CDP: grace only.
  let cdp: Promise<unknown> | undefined;
  const watchWindowOpen = () => cdp ??= page.context().newCDPSession(page)
    .then((s) => { s.on('Page.windowOpen', () => { opened++; }); return s.send('Page.enable'); })
    .catch(() => {});

  let observing: Promise<unknown> | undefined; // T20: the mutation clock is installed in every new document of this page
  const loc = (e: UiElement): Locator => page.locator(e.selector);

  async function readValues(fields: UiElement[]): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const f of fields) {
      const v = await loc(f).evaluate((n: any) => ({ value: String(n.value ?? ''), type: String(n.type ?? ''), ac: String(n.getAttribute('autocomplete') ?? '') }), undefined, { timeout })
        .catch(() => undefined);
      if (v) out[f.selector] = v.type === 'password' || SENSITIVE_AUTOCOMPLETE.test(v.ac) ? REDACTED : v.value;
    }
    return out;
  }
  const fillable = (s: Snap) => s.elements.filter((e) => FILLABLE.has(e.tag.toLowerCase()) && e.inputType !== 'file' && !['submit', 'button', 'reset', 'image'].includes(e.inputType ?? ''));

  async function exec(a: Action, snap: Snap): Promise<ExecResult> {
    opts.signal?.throwIfAborted();
    await watchWindowOpen();
    if (opts.settle === 'idle') await (observing ??= page.addInitScript(quietFor).catch(() => {}));
    dialogs = [];
    popups = [];
    closing = [];
    opened = 0;
    let navPending = false, navStarted = false, navigated = false, status: number | undefined, settleMs = 0;
    let wake = () => {}, cancelled = false;
    navCancelled = () => { cancelled = true; if (!navStarted) { navPending = false; wake(); } };
    const main = (f: Frame) => f === page.mainFrame();
    const isMainNav = (r: Request) => { try { return r.isNavigationRequest() && main(r.frame()); } catch { return false; } };
    // T20: fetch/XHR in flight that the action started (polling started before it is bounded by the cap only).
    const inFlight = new Set<Request>();
    const isData = (r: Request) => ['fetch', 'xhr'].includes(r.resourceType());
    const onReq = (r: Request) => { if (isMainNav(r)) navPending = navStarted = true; if (isData(r)) inFlight.add(r); };
    let netAt = 0; // when the last tracked fetch/XHR ended: its response is rendered after that
    const onDone = (r: Request) => { if (inFlight.delete(r)) netAt = Date.now(); };
    const onFail = (r: Request) => { if (inFlight.delete(r)) netAt = Date.now(); if (isMainNav(r)) { navPending = false; wake(); } };
    const onNav = (f: Frame) => { if (main(f)) { navigated = true; navPending = false; wake(); } };
    const onRes = (r: Response) => { if (isMainNav(r.request())) status = r.status(); };
    page.on('request', onReq).on('requestfinished', onDone).on('requestfailed', onFail).on('framenavigated', onNav).on('response', onRes);

    // T20: quiet = no DOM mutation for quietMs and no fetch/XHR in flight; never longer than capMs. The mutation clock
    // starts at document creation (init script), so a page that is already quiet returns at once. The page could fake its
    // own mutation clock, which only shortens or lengthens this wait within the cap.
    const idle = async () => {
      if (opts.settle !== 'idle') return;
      const t0 = Date.now(), until = t0 + SETTLE.capMs, dom = opts.domQuietMs ?? SETTLE.quietMs;
      try {
        while (Date.now() < until) {
          opts.signal?.throwIfAborted();
          const since = await page.evaluate(quietFor).catch(() => 0); // a document being replaced: not quiet yet
          const net = inFlight.size ? 0 : Date.now() - netAt;
          if (since >= dom && net >= SETTLE.quietMs) return;
          // Sleep until the quiet window could end (re-checked then), polling while a request is in flight.
          const wait = Math.max(SETTLE.pollMs, dom - since, SETTLE.quietMs - net);
          await new Promise((r) => setTimeout(r, Math.min(wait, Math.max(1, until - Date.now()))));
        }
      } finally { settleMs += Date.now() - t0; }
    };

    // Inside sb.action: wait for a navigation the step started to commit, so action() counts and re-checks it.
    const settle = async () => {
      // shortcut: fixed grace for JS-scheduled effects (requestSubmit navigation, window.open); raise it if slow apps miss navigations.
      const t0 = Date.now();
      await new Promise((r) => setTimeout(r, GRACE_MS));
      settleMs += Date.now() - t0;
      if (navPending) await new Promise<void>((r) => { const t = setTimeout(r, timeout); wake = () => { clearTimeout(t); r(); }; });
      if (navigated) await page.waitForLoadState('domcontentloaded', { timeout }).catch(() => {});
      if (popups.length < opened) {
        await new Promise<void>((r) => { const t = setTimeout(r, timeout); popupWake = () => { if (popups.length >= opened) { clearTimeout(t); r(); } }; });
        popupWake = () => {};
      }
      await Promise.all(closing);
      await idle();
    };
    const act = (fn: () => Promise<unknown>) => sb.action(async () => { await fn(); await settle(); });
    const goto = async (url: string) => { const res = await sb.goto(page, url); status ??= res?.status(); await idle(); };

    const result = (r: Partial<ExecResult>): ExecResult => ({
      ok: true, navigated, url: page.url(), settleMs, ...(status !== undefined && { status }),
      ...(dialogs.length && { dialogs }), ...(popups.length && { popups }), ...r,
    });
    const element = (id: string) => snap.elements.find((e) => e.id === id);

    try {
      switch (a.kind) {
        case 'navigate': {
          const res = await sb.goto(page, a.url);
          status ??= res?.status();
          await idle();
          const acceptLanguage = await res?.request().allHeaders().then((h) => h['accept-language'], () => undefined);
          return result(acceptLanguage ? { acceptLanguage } : {});
        }
        case 'click': {
          const e = element(a.elementId);
          if (!e) return result({ ok: false, error: 'unknown-element' });
          // A click on the app's language switcher is a user locale switch: record values for lost-state.
          const valuesBefore = snap.localeLinks?.some((l) => l.selector === e.selector) ? await readValues(fillable(snap)) : undefined;
          await act(() => loc(e).click({ timeout }));
          if (valuesBefore) return result({ valuesBefore, localeSwitchBy: 'app-control' });
          break;
        }
        case 'fill': {
          const e = element(a.elementId);
          if (!e) return result({ ok: false, error: 'unknown-element' });
          // Double guard behind checkPolicy: the snapshot type and the live type.
          const live = await loc(e).getAttribute('type', { timeout }).catch(() => null);
          const t = [e.inputType, live?.toLowerCase()].find((x) => x === 'password' || x === 'file');
          if (t) return result({ ok: false, denied: t === 'password' ? 'password-field' : 'file-input' });
          const valuesBefore = await readValues(e.formId ? fillable(snap).filter((f) => f.formId === e.formId) : [e]);
          await act(() => loc(e).fill(a.value, { timeout }));
          return result({ valuesBefore });
        }
        case 'submit': {
          const e = snap.elements.find((x) => x.formId === a.formId);
          if (!e) return result({ ok: false, error: 'unknown-form' });
          // T125: wait for the scheduled navigation itself, not only the grace (under load it starts later, and the next
          // snapshot would still show the form). Set only if no main-frame navigation request was seen yet.
          await act(async () => { if (await loc(e).evaluate(submitNavigates, undefined, { timeout }) && !navStarted && !cancelled) navPending = true; });
          break;
        }
        case 'reload': {
          const valuesBefore = await readValues(fillable(snap));
          await act(() => page.reload({ timeout }));
          return result({ valuesBefore });
        }
        case 'back':
          await act(() => page.goBack({ timeout }));
          break;
        case 'switch-locale': {
          const valuesBefore = await readValues(fillable(snap));
          const error = await switchLocale(a.locale, snap);
          const k = opts.localeStrategy.kind;
          const localeSwitchBy = k === 'path' || k === 'query' ? 'url' : k === 'cookie' ? 'cookie' : k === 'selector' ? 'app-control' : undefined;
          return result({ valuesBefore, ...(localeSwitchBy && { localeSwitchBy }), ...(error && { ok: false, error }) });
        }
      }
      return result({});
    } catch (e) {
      // The loop must stop on these; everything else is an ordinary page error.
      if (e instanceof ScanLimitError || e instanceof NavigationBlockedError || (e as Error)?.name === 'AbortError') throw e;
      opts.signal?.throwIfAborted();
      if (sb.signal.aborted) throw new ScanLimitError('aborted', 'Scan aborted or deadline exceeded');
      return result({ ok: false, error: (e as Error)?.message?.split('\n')[0] ?? String(e) });
    } finally {
      page.off('request', onReq).off('requestfinished', onDone).off('requestfailed', onFail).off('framenavigated', onNav).off('response', onRes);
    }

    /** Returns an error code, or undefined on success. */
    async function switchLocale(locale: string, s: Snap): Promise<string | undefined> {
      const st = opts.localeStrategy;
      const u = new URL(page.url());
      switch (st.kind) {
        case 'path': {
          const segs = u.pathname.split('/'); // ['', first, ...]
          if (segs[1] && opts.locales.some((l) => sameLocale(l, segs[1]!))) segs[1] = locale;
          else segs.splice(1, 0, locale);
          u.pathname = segs.join('/');
          await goto(u.href);
          return;
        }
        case 'query':
          u.searchParams.set(st.param, locale);
          await goto(u.href);
          return;
        case 'cookie':
          // `url` makes a host-only cookie for the current page's host, which SecureBrowser already checked is in scope.
          await page.context().addCookies([{ name: st.name, value: locale, url: u.origin }]);
          await act(() => page.reload({ timeout }));
          return;
        case 'selector': {
          const links = s.localeLinks ?? [];
          const link = links.find((l) => sameLocale(l.locale, locale)) ?? links.find((l) => sameLocale(l.locale.split(/[-_]/)[0]!, locale.split(/[-_]/)[0]!));
          if (!link) return 'no-selector';
          const target = page.locator(link.selector);
          await act(async () => {
            if (await target.evaluate((n) => n.tagName, undefined, { timeout }) !== 'OPTION') return target.click({ timeout });
            // <select> language switcher: select the option rather than click it.
            await target.locator('xpath=ancestor::select[1]').selectOption((await target.elementHandle({ timeout }))!, { timeout });
          });
          return;
        }
        case 'context':
          return 'needs-new-context';
      }
    }
  }

  return { exec };
}
