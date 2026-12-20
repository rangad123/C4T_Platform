// In-page discovery: one evaluate (after installHelpers) → PageSnapshot. Page strings come back as data only;
// selectors come from the @l10n/checks `sel` helper. Open shadow roots and visible same-origin frames are entered (T31):
// their elements and texts follow the main document's, with Playwright selectors through the host/frame.
import type { Page } from 'playwright';
import { childFrames, installHelpers, type InPageHelpers } from '@l10n/checks';
import type { FormInfo, PageSnapshot, UiElement } from './state.ts';

const LIMITS = {
  q: 'a[href], button, input:not([type=hidden i]), select, textarea, summary, [role=tab], [role=menuitem], [role=button], [role=link], [role=switch], [aria-haspopup], [aria-expanded]',
  maxTexts: 300, textLen: 200, nameLen: 200, scanLimit: 20_000, maxLocaleSources: 100,
  // T128: sel() costs O(DOM) per finder query, so each pass stops at a work count (nodes visited plus finder's queries times the
  // DOM size), which does not depend on machine speed (`workCut`). 3M is about 1 s of work under load, 1.5x what the 5000-row
  // page needs (normal pages: under 0.01M). T135: a node whose reads reach page code (a page getter or method) costs `pageRead`,
  // so slow page getters stop a pass at the 4th such node. The time cap is a last resort for work the count still misses (`timeCut`,
  // T113/T118); the 5000-row page with the CPU slowed 10x stays far inside it.
  workBudget: 3_000_000, pageRead: 750_000, passBudgetMs: 30_000,
  // T42: an element's full text (children included) for the plural check, only when short and inline-only.
  inlineLen: 100, inlineKids: 6,
};

interface RawLocale { selector: string; raws: string[]; all: boolean; href?: string }
interface Raw {
  title: string; lang: string | null; dir: string; elements: UiElement[]; forms: FormInfo[];
  texts: { selector: string; text: string; lang?: string }[]; inlineTexts: { selector: string; text: string }[]; textSample: string; locales: RawLocale[]; validationMessages: string[];
  timeCut: string[]; workCut: string[];
}

// Runs in the page. Every element is wrapped in try/catch so a throwing getter only drops that element.
function collect(a: typeof LIMITS & { maxElements: number; maxTextChars: number }): Raw {
  const H = (globalThis as any).__l10nChecks as InPageHelpers;
  const getAttr = Element.prototype.getAttribute;
  const attr = (el: Element, n: string): string | null => { const v = getAttr.call(el, n); return typeof v === 'string' ? v : null; };
  const clean = (s: unknown, n: number) => typeof s === 'string' ? s.slice(0, n * 5).replace(/\s+/g, ' ').trim().slice(0, n) : '';
  const abs = (h: string | null) => {
    if (h === null || h.length > 2048) return undefined;
    try { return new URL(h, document.baseURI).href; } catch { return undefined; }
  };
  // checkVisibility also catches content-visibility:hidden subtrees (closed <details>), which analyzable() misses.
  // T119: the DOM does not change during collect, so each element's visibility and selector are computed once (controls are texts
  // too) and finder's candidate counts are shared across calls (a candidate like "p" is counted once, not once per paragraph).
  const shown = new Map<Element, boolean>(), sels = new Map<Element, string>(), counts = new Map<Node, Map<string, number>>();
  const visible = (el: Element) => { let v = shown.get(el); if (v === undefined) shown.set(el, v = H.analyzable(el) && el.checkVisibility()); return v; };
  // T128: work counts each finder query (a new entry in `counts`) at the document's size.
  const domSize = document.getElementsByTagName('*').length;
  let work = 0;
  const queries = () => { let n = 0; for (const m of counts.values()) n += m.size; return n; };
  const sel = (el: Element) => {
    let s = sels.get(el);
    if (s === undefined) { const q = queries(); sels.set(el, s = H.sel(el, counts)); work += (queries() - q) * domSize; }
    return s;
  };
  const safe = <T>(f: () => T, d: T): T => { try { return f(); } catch { return d; } };
  // T135: does a read collect makes on every node it visits run page code (a non-native getter or method on the node or its prototypes)?
  // value/checked/type/name/form/labels are left out: React's value tracker and component classes define them on normal pages.
  // shortcut: a page can fake "[native code]" (bound functions, a patched toString); such a page still meets the time cap.
  const READS = new Set(['textContent', 'childNodes', 'parentElement', 'parentNode', 'nodeValue', 'matches', 'closest', 'checkVisibility', 'getRootNode',
    'getBoundingClientRect', 'localName', 'tagName', 'getAttribute', 'hasAttribute', 'attributes', 'classList', 'className', 'id', 'querySelectorAll',
    'firstElementChild', 'childElementCount']);
  const fnString = Function.prototype.toString, protoPaged = new Map<object, boolean>();
  const pageCode = (o: object) => Object.getOwnPropertyNames(o).some((n) => {
    if (!READS.has(n)) return false;
    const d = Object.getOwnPropertyDescriptor(o, n)!, f = d.get ?? d.value;
    try { return typeof f === 'function' && !/\{\s*\[native code\]\s*\}$/.test(fnString.call(f)); } catch { return true; }
  });
  const chainPaged = (o: object | null): boolean => {
    if (!o) return false;
    let v = protoPaged.get(o);
    if (v === undefined) protoPaged.set(o, v = pageCode(o) || chainPaged(Object.getPrototypeOf(o)));
    return v;
  };
  const paged = (n: Node) => { try { return pageCode(n) || chainPaged(Object.getPrototypeOf(n)); } catch { return true; } };
  const ids = new Set<string>();
  const uniq = (s: string) => { let id = s, i = 1; while (ids.has(id)) id = `${s}~${++i}`; ids.add(id); return id; };
  const INPUT_ROLES: Record<string, string> = { submit: 'button', button: 'button', reset: 'button', image: 'button', checkbox: 'checkbox', radio: 'radio', range: 'slider', number: 'spinbutton', search: 'searchbox' };
  const TAG_ROLES: Record<string, string> = { a: 'link', button: 'button', summary: 'button', select: 'combobox', textarea: 'textbox' };
  const CONTROLS = new Set(['input', 'button', 'select', 'textarea']);
  const formElements = Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, 'elements')?.get;
  const SECRET_AC = /(^|\s)(cc-[a-z-]+|current-password|new-password|one-time-code)(\s|$)/i;

  function nameOf(el: Element, tag: string, type?: string): string {
    const text = (e: Element | null) => (e ? clean(e.textContent, a.nameLen) : '');
    const by = (attr(el, 'aria-labelledby') ?? '').split(/\s+/).filter(Boolean).slice(0, 5).map((id) => text(document.getElementById(id))).join(' ');
    const labels = (el as HTMLInputElement).labels;
    const own = tag === 'input' || tag === 'select' || tag === 'textarea' ? '' : el.textContent;
    // Only button-like inputs expose their value as a name (never a typed or password value).
    const value = tag === 'input' && INPUT_ROLES[type ?? ''] === 'button' ? (el as HTMLInputElement).value : '';
    for (const c of [attr(el, 'aria-label'), by, labels ? Array.from(labels, text).join(' ') : '', own, attr(el, 'title'), attr(el, 'placeholder'), value]) {
      const n = clean(c, a.nameLen);
      if (n) return n;
    }
    return '';
  }

  const elements: UiElement[] = [];
  const forms: FormInfo[] = [];
  const formIds = new Map<Element, string>();
  // T82: H.all enters recorded closed shadow roots, but Playwright selectors cannot, so their controls are not offered as actions.
  const inClosedRoot = (el: Element) => { for (let r = el.getRootNode(); r instanceof ShadowRoot; r = r.host.getRootNode()) if (r.mode === 'closed') return true; return false; };
  const all = H.all(a.q).filter((el) => !inClosedRoot(el));
  const timeCut: string[] = [], workCut: string[] = [];
  const elementDeadline = performance.now() + a.passBudgetMs;
  for (let i = 0; i < all.length && i < a.scanLimit && elements.length < a.maxElements; i++, work++) {
    const el = all[i];
    if (work >= a.workBudget || paged(el) && (work += a.pageRead) >= a.workBudget) { workCut.push('elements'); break; }
    if (performance.now() >= elementDeadline) { timeCut.push('elements'); break; }
    try {
      if (!visible(el) || el.matches(':disabled') || attr(el, 'aria-disabled') === 'true') continue;
      const tag = el.localName;
      const type = tag === 'input' || tag === 'button' ? String((el as HTMLInputElement).type).toLowerCase().slice(0, 20) : undefined;
      const href = tag === 'a' ? abs(attr(el, 'href')) : undefined;
      if (tag === 'a' && !href) continue; // unparseable or oversized href: never offered as an action
      const explicit = clean(attr(el, 'role'), 30).split(' ')[0].toLowerCase();
      const selector = sel(el);
      const e: UiElement = {
        id: uniq(selector), role: explicit || (tag === 'input' ? INPUT_ROLES[type ?? ''] ?? 'textbox' : TAG_ROLES[tag] ?? 'generic'),
        tag, name: nameOf(el, tag, type), selector, inNav: !!el.closest('nav, [role=navigation], header'), visible: true, enabled: true,
      };
      if (type) e.inputType = type;
      if (href) e.href = href;
      if (tag === 'a' && el.hasAttribute('download')) e.download = true;
      const max = attr(el, 'maxlength');
      if ((tag === 'input' || tag === 'textarea') && max && /^\d{1,9}$/.test(max)) e.maxLength = Number(max);
      const ac = attr(el, 'autocomplete');
      if (ac && CONTROLS.has(tag)) e.autocomplete = clean(ac, 100).toLowerCase();
      const f = CONTROLS.has(tag) ? (el as HTMLInputElement).form : null;
      if (f instanceof HTMLFormElement) {
        if (!formIds.has(f)) {
          const fid = sel(f);
          formIds.set(f, fid);
          const m = attr(f, 'method')?.toLowerCase() ?? null, act = attr(f, 'action');
          // No method and no action: likely a JS-handled form, so the method is unknown.
          const method = m === 'get' || m === 'post' || m === 'dialog' ? m : m !== null || act !== null ? 'get' : null;
          // Walked by hand (not FormData, which fires page `formdata` handlers); prototype getter because <input name=elements> shadows f.elements.
          const fields: { name: string; value: string }[] = [];
          for (const c of Array.from((formElements?.call(f) ?? []) as ArrayLike<HTMLInputElement>).slice(0, 100)) {
            const t = String(c.type).toLowerCase(), n = String(c.name ?? '');
            if (!n || !['input', 'select', 'textarea'].includes(c.localName) || c.matches(':disabled') || ['submit', 'button', 'reset', 'image'].includes(t) ||
              ((t === 'checkbox' || t === 'radio') && !c.checked)) continue;
            const secret = t === 'password' || t === 'file' || SECRET_AC.test(attr(c, 'autocomplete') ?? '');
            fields.push({ name: n.slice(0, 200), value: secret ? '' : String(c.value ?? '').slice(0, 500) });
          }
          forms.push({ id: fid, method, action: act === null ? null : abs(act) ?? null, fields });
        }
        e.formId = formIds.get(f);
      }
      elements.push(e);
    } catch { /* hostile or detached element: skip */ }
  }

  const texts: Raw['texts'] = [];
  const inlineTexts: Raw['inlineTexts'] = [];
  // Phrasing tags whose text reads as one run with the parent's ("<b>3</b> items"); no br, img, svg, sub/sup or controls.
  const INLINE = new Set(['b', 'strong', 'i', 'em', 'span', 'small', 'mark', 'bdi', 'bdo', 'data', 'time', 'abbr', 'u', 'font']);
  let textSample = '';
  const seen = new Set<Element>();
  const SKIP = 'script, style, noscript, template, textarea, select, [aria-hidden="true"]';
  const bare = new Set<Element>();
  // First (or last) non-blank text box inside an element, as rendered.
  const edge = (el: Node, last: boolean): DOMRect | undefined => {
    const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let t: Node | null = null;
    for (let n = w.nextNode(); n; n = w.nextNode()) if (/\S/.test(n.nodeValue ?? '')) { t = n; if (!last) break; }
    if (!t) return undefined;
    const r = document.createRange();
    r.selectNodeContents(t);
    const rs = r.getClientRects();
    return rs[last ? rs.length - 1 : 0];
  };
  // T101: adjacent elements are apart only where their rendered boxes are: on different lines, or a gap ≥ .25em (margin, padding).
  // max() of both orders covers RTL, where the next element sits to the left.
  const apart = (a: Node, b: Element): boolean => {
    const x = edge(a, true), y = edge(b, false);
    if (!x || !y) return false;
    if (y.top >= x.bottom - 1 || x.top >= y.bottom - 1) return true;
    return Math.max(y.left - x.right, x.left - y.right) >= 0.25 * parseFloat(getComputedStyle(b).fontSize);
  };
  // T78/T101: textContent, plus a space between adjacent element siblings that render apart ("<b>3</b><i style="margin-left:.4em">items</i>"
  // reads "3 items"); touching ones ("<b>bold</b><i>er</i>") and text next to an element ("item<b>s</b>") stay one word.
  const txt = (el: Node): string => {
    let s = '', prev: Node | null = null;
    for (const c of Array.from(el.childNodes)) {
      if (c.nodeType === 1) { s += (prev && apart(prev, c as Element) ? ' ' : '') + txt(c); prev = c; } else if (c.nodeType === 3) { s += c.nodeValue ?? ''; prev = null; }
    }
    return s;
  };
  // T42: full text (children included) of an element with few, inline, non-interactive children, ≤ inlineLen; '' otherwise.
  const joined = (el: Element): string => {
    if (!el.firstElementChild || el.childElementCount > a.inlineKids || (el.textContent ?? '').length > a.inlineLen * 5) return '';
    const kids = Array.from(el.querySelectorAll('*'));
    const inline = kids.length <= a.inlineKids && kids.every((k) => INLINE.has(k.localName) && !k.matches(a.q) && !k.matches(SKIP) &&
      /^inline(-block)?$/.test(getComputedStyle(k).display) && visible(k));
    const full = inline ? clean(txt(el), a.inlineLen + 1) : '';
    return full.length <= a.inlineLen ? full : '';
  };
  const walker = H.textWalker();
  const deadline = performance.now() + a.passBudgetMs;
  work = 0;
  for (let n = walker.nextNode(), k = 0; n && k < a.scanLimit && texts.length < a.maxTexts; n = walker.nextNode(), k++, work++) {
    if (work >= a.workBudget) { workCut.push('texts'); break; }
    if (performance.now() >= deadline) { timeCut.push('texts'); break; }
    try {
      const p = n.parentElement;
      if (!p || seen.has(p) || !/\S/.test((n.nodeValue ?? '').slice(0, 1000))) continue;
      seen.add(p);
      if (paged(p) && (work += a.pageRead) >= a.workBudget) { workCut.push('texts'); break; }
      if (p.closest(SKIP) || !visible(p)) continue;
      let raw = '';
      for (const c of Array.from(p.childNodes)) {
        if (c.nodeType === 3) raw += (c.nodeValue ?? '').slice(0, a.textLen * 5) + ' ';
        if (raw.length > a.textLen * 5) break;
      }
      const t = clean(raw, a.textLen);
      if (!t) continue;
      // Nearest element-level lang (html/body are the page language, page-language's territory).
      const lg = p.closest('[lang]:not(html, body)');
      const selector = sel(p);
      texts.push({ selector, text: t, ...(lg && { lang: clean(attr(lg, 'lang'), 35) }) });
      const full = joined(p);
      if (full && full !== t) inlineTexts.push({ selector, text: full });
      // T74/T78: ancestors with no direct text ("<p><span><b>3</b></span> <i>items</i></p>"), each once. Stops where joined() fails:
      // an ancestor holds a superset of the descendants, so it fails too. Selector only on a hit: sel() is O(DOM).
      let prev = t;
      for (let q = p.parentElement; q && !bare.has(q) && bare.add(q) && !Array.from(q.childNodes).some((c) => c.nodeType === 3 && /\S/.test(c.nodeValue ?? '')) && visible(q); q = q.parentElement) {
        const qf = joined(q);
        if (!qf) break;
        if (qf !== prev) inlineTexts.push({ selector: sel(q), text: qf });
        prev = qf;
      }
      if (textSample.length < a.maxTextChars) textSample += (textSample ? '\n' : '') + t;
    } catch { /* skip */ }
  }

  const locales: RawLocale[] = [];
  const tag35 = (v: string | null) => (v && v.length <= 35 ? v : '!'); // longer is never a usable tag; '!' fails validation
  for (const el of Array.from(document.querySelectorAll('[hreflang], a[href][lang]')).slice(0, a.maxLocaleSources)) {
    try { locales.push({ selector: sel(el), raws: [tag35(attr(el, 'hreflang') ?? attr(el, 'lang'))], all: false, href: abs(attr(el, 'href')) }); } catch { /* skip */ }
  }
  for (const s of Array.from(document.querySelectorAll('select')).slice(0, a.maxLocaleSources)) {
    try {
      const raws = Array.from(s.options).slice(0, 300).map((o) => o.value).filter(Boolean).map(tag35);
      if (raws.length >= 2) locales.push({ selector: sel(s), raws, all: true });
    } catch { /* skip */ }
  }

  // Every control, hidden ones included: a page may copy a hidden field's message into its own text.
  // shortcut: read at snapshot time, so a message the page copied before the field became valid is not known; record on `invalid` if that shows up.
  const validationMessages = new Set<string>();
  for (const c of Array.from(document.querySelectorAll('input, select, textarea')).slice(0, a.maxElements)) {
    const m = safe(() => clean((c as HTMLInputElement).validationMessage, a.textLen), '');
    if (m) validationMessages.add(m);
  }

  const root = document.documentElement;
  return {
    validationMessages: [...validationMessages],
    title: safe(() => clean(document.title, 300), ''), lang: safe(() => attr(root, 'lang')?.slice(0, 100) ?? null, null),
    dir: safe(() => getComputedStyle(document.body ?? root).direction, 'ltr'), elements, forms, texts, inlineTexts, textSample: textSample.slice(0, a.maxTextChars), locales, timeCut, workCut,
  };
}

const LANGUAGE_NAMES = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' });

/** Canonical BCP-47 tag with a known language subtag ("de_DE" → "de-DE"); undefined for x-default, "price", junk. */
export function canonicalLocale(raw: string): string | undefined {
  try {
    const [c] = Intl.getCanonicalLocales(raw.replace(/_/g, '-'));
    const lang = new Intl.Locale(c).language;
    return lang !== 'und' && LANGUAGE_NAMES.of(lang) ? c : undefined;
  } catch {
    return undefined;
  }
}

const str = (v: unknown, n: number) => (typeof v === 'string' ? v.slice(0, n) : '');

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/**
 * Phase 4 T14(e), T52: the page `<loc>` URLs (first 500) of `origin`'s robots.txt `Sitemap:` files and /sitemap.xml, following
 * sitemap-index children one level deep; sitemap files (gzip too) must be same-origin, at most 10 are read (20 tried). Fetched by the page itself
 * so the scope route and the network guard apply. Untrusted data: the caller scope- and policy-checks every URL. Any failure = none.
 * T88: `onSkip('not a sitemap')` for a sitemap that loads (200) but has no `<urlset>`/`<sitemapindex>` (a soft-404).
 */
export async function sitemapUrls(page: Page, origin: string, onSkip?: (reason: string) => void): Promise<string[]> {
  const base = new URL(origin).origin;
  // null = failed. A gzip body (magic 1f 8b; a Content-Encoding: gzip one is already decoded by fetch) is inflated in the page.
  // T64/T88: inflated as chunks arrive; at 10 MB of (inflated) bytes the fetch is cancelled and the text is cut after the last
  // complete </loc> or </url>, so the URLs read so far count. A corrupt or truncated gzip body fails to inflate (= failed).
  const get = async (u: string): Promise<string | null> => {
    const t: unknown = await page.evaluate(async (u) => {
      try {
        const r = await fetch(u, { redirect: 'error' });
        if (!r.ok || !r.body) return null;
        const raw = r.body.getReader();
        let head = await raw.read(); // sniff the gzip magic, then replay it; T106: join chunks until 2 bytes (a 1-byte first chunk)
        while (!head.done && head.value.length < 2) {
          const c = await raw.read();
          if (c.done) break;
          const j = new Uint8Array(head.value.length + c.value.length);
          j.set(head.value); j.set(c.value, head.value.length);
          head = { done: false, value: j };
        }
        const gz = !head.done && head.value[0] === 0x1f && head.value[1] === 0x8b;
        const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
          async pull(ctl) { if (head.done) return ctl.close(); ctl.enqueue(head.value); head = await raw.read(); },
          cancel: (e) => raw.cancel(e),
        });
        const rd = (gz ? body.pipeThrough(new DecompressionStream('gzip')) : body).getReader(), dec = new TextDecoder();
        let s = '', n = 0;
        for (let c = await rd.read(); !c.done; c = await rd.read()) {
          s += dec.decode(c.value, { stream: true });
          if ((n += c.value.length) >= 10_000_000) {
            void rd.cancel().catch(() => {});
            return s.slice(0, Math.max(s.lastIndexOf('</loc>'), s.lastIndexOf('</url>')) + 6);
          }
        }
        return s + dec.decode();
      } catch { return null; }
    }, u).catch(() => null);
    return typeof t === 'string' ? t : null;
  };
  const sameOrigin = (u: string) => { try { const x = new URL(u, base); return x.origin === base ? x.href : null; } catch { return null; } };
  const locs = (xml: string) => [...xml.matchAll(/<loc>\s*([^<]{1,2048}?)\s*<\/loc>/g)].slice(0, 1000)
    .map((m) => m[1].replace(/&(amp|lt|gt|quot|apos);/g, (_, k: string) => XML_ENTITIES[k]));
  const robots = [...((await get(`${base}/robots.txt`)) ?? '').matchAll(/^[ \t]*sitemap[ \t]*:[ \t]*(\S+)/gim)].map((m) => m[1]);
  const queue = [...robots, `${base}/sitemap.xml`].map(sameOrigin).filter((u): u is string => u !== null).map((u) => ({ u, top: true }));
  const seen = new Set<string>(), urls = new Set<string>();
  let read = 0; // T60: only sitemaps that load and parse count toward the 10-file cap; `seen` (all attempts) is hard-capped at 20
  for (let i = 0; i < queue.length && read < 10 && seen.size < 20 && urls.size < 500; i++) {
    const { u, top } = queue[i];
    if (seen.has(u)) continue;
    seen.add(u);
    const xml = await get(u);
    if (xml === null) continue;
    if (!/<(urlset|sitemapindex)[\s>]/.test(xml)) { onSkip?.('not a sitemap'); continue; }
    read++;
    if (/<sitemapindex[\s>]/.test(xml)) { // children are followed from a top-level index only
      if (top) for (const c of locs(xml)) { const s = sameOrigin(c); if (s) queue.push({ u: s, top: false }); }
      continue;
    }
    for (const l of locs(xml)) if (urls.size < 500 && !/\.xml(\.gz)?$/i.test(l.split(/[?#]/)[0])) urls.add(l); // stray child sitemaps are not pages
  }
  return [...urls];
}

export async function discover(page: Page, opts: { locale: string; maxElements?: number; maxTextChars?: number }): Promise<PageSnapshot> {
  const maxElements = opts.maxElements ?? 200, maxTextChars = opts.maxTextChars ?? 4000;
  const read = async () => { await installHelpers(page); return page.evaluate(collect, { ...LIMITS, maxElements, maxTextChars }); };
  let r: Awaited<ReturnType<typeof read>>;
  try {
    r = await read();
  } catch (e) {
    // A late JS/redirect navigation can replace the document mid-read; wait for the new one and retry once.
    if (!/Execution context was destroyed|navigation/i.test((e as Error).message)) throw e;
    await page.waitForLoadState('domcontentloaded').catch(() => {});
    r = await read();
  }
  // shortcut: frames add elements, forms and texts only (not locale links or validation messages); add them if a framed app needs it.
  for (const t of await childFrames(page).catch(() => [])) {
    if (!t.checked || (Array.isArray(r.elements) && r.elements.length >= maxElements)) continue;
    const f = await (async () => { await installHelpers(t.frame as unknown as Page); return t.frame.evaluate(collect, { ...LIMITS, maxElements, maxTextChars }); })().catch(() => null);
    if (!f) continue;
    const at = (x: unknown) => (typeof x === 'string' ? t.element + x : x as string);
    const arr = <T>(x: T[] | undefined): T[] => (Array.isArray(x) ? x : []); // page output is untrusted
    r = { ...r,
      elements: [...arr(r.elements), ...arr(f.elements).map((e) => ({ ...e, id: at(e?.id), selector: at(e?.selector), ...(e?.formId !== undefined && { formId: at(e.formId) }) }))],
      forms: [...arr(r.forms), ...arr(f.forms).map((x) => ({ ...x, id: at(x?.id) }))],
      texts: [...arr(r.texts), ...arr(f.texts).map((x) => ({ ...x, selector: at(x?.selector) }))],
      inlineTexts: [...arr(r.inlineTexts), ...arr(f.inlineTexts).map((x) => ({ ...x, selector: at(x?.selector) }))],
      timeCut: [...arr(r.timeCut), ...arr(f.timeCut)], workCut: [...arr(r.workCut), ...arr(f.workCut)] };
  }
  // Re-bound in Node: page scripts can patch the built-ins collect() uses, so its output is untrusted data.
  const isStr = (...v: unknown[]) => v.every((x) => typeof x === 'string');
  const localeLinks: NonNullable<PageSnapshot['localeLinks']> = [];
  for (const l of (r.locales ?? []).slice(0, 2 * LIMITS.maxLocaleSources)) {
    if (!isStr(l?.selector) || !Array.isArray(l.raws)) continue;
    const tags = l.raws.slice(0, 300).map((x) => (typeof x === 'string' ? canonicalLocale(x) : undefined));
    // A <select> counts only when every option is a locale (sort or filter selects are not language pickers).
    if (l.all && !tags.every(Boolean)) continue;
    for (const locale of tags) if (locale) localeLinks.push({ selector: l.selector, locale, ...(isStr(l.href) ? { href: l.href } : {}) });
  }
  const cut = (c: unknown) => (['elements', 'texts'] as const).filter((p) => Array.isArray(c) && c.includes(p));
  const timeCut = cut(r.timeCut), workCut = cut(r.workCut);
  return {
    url: page.url(), locale: opts.locale, title: str(r.title, 300), lang: typeof r.lang === 'string' ? r.lang.slice(0, 100) : null, dir: str(r.dir, 10) || 'ltr',
    elements: (r.elements ?? []).slice(0, maxElements).filter((e) => isStr(e?.id, e?.selector, e?.role, e?.tag, e?.name)),
    forms: (r.forms ?? []).filter((f) => isStr(f?.id)).map((f) => ({ ...f,
      fields: Array.isArray(f.fields) ? f.fields.slice(0, 100).filter((x) => isStr(x?.name, x?.value)) : [] })),
    textSample: str(r.textSample, maxTextChars),
    texts: (r.texts ?? []).slice(0, LIMITS.maxTexts).filter((t) => isStr(t?.selector, t?.text)).map((t) => {
      const lang = typeof t.lang === 'string' ? canonicalLocale(t.lang) : undefined;
      return { selector: t.selector, text: t.text.slice(0, LIMITS.textLen), ...(lang && { lang }) };
    }),
    localeLinks,
    ...(Array.isArray(r.inlineTexts) && r.inlineTexts.length > 0 &&
      { inlineTexts: r.inlineTexts.slice(0, LIMITS.maxTexts).filter((t) => isStr(t?.selector, t?.text)).map((t) => ({ selector: t.selector, text: t.text.slice(0, LIMITS.inlineLen) })) }),
    ...(timeCut.length > 0 && { timeCut }),
    ...(workCut.length > 0 && { workCut }),
    ...(Array.isArray(r.validationMessages) && r.validationMessages.length > 0 &&
      { validationMessages: r.validationMessages.slice(0, 50).filter((m) => isStr(m)).map((m) => m.slice(0, LIMITS.textLen)) }),
  };
}
