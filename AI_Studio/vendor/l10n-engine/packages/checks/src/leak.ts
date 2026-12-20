// Phase 4 T12: implementation artefacts in rendered text. Unrendered ICU syntax, interpolation tokens ({x}, {{x}}, ${x},
// printf), markup or entities shown as text, a JS object stringified into the page ("[object HTMLDivElement]"), and headings/controls with no content at all. Opt-in (extraChecks), so the
// frozen Stage 1 output is unchanged. Page strings are untrusted: every regex here is linear (no nested quantifiers) and
// runs on at most MAX_TEXT characters per string.
import type { Check, CheckContext, InPageHelpers } from './shared.ts';
import { finding, installHelpers, notChecked } from './shared.ts';

const DETECTOR = 'checks/text-leak@1';
const MAX_TEXT = 2000;

export type LeakKind = 'icu' | 'interpolation' | 'printf' | 'markup' | 'entity' | 'object';
const SUBCATEGORY: Record<LeakKind | 'empty', string> = { icu: 'raw-icu', interpolation: 'raw-placeholder', printf: 'raw-placeholder', markup: 'raw-markup', entity: 'raw-markup', object: 'raw-object', empty: 'empty-text' };
const CONFIDENCE: Record<LeakKind, number> = { icu: 0.9, interpolation: 0.85, printf: 0.8, markup: 0.7, entity: 0.7, object: 0.9 };

const TAGS = 'a|b|i|u|s|em|strong|span|div|p|br|hr|img|small|sup|sub|mark|ul|ol|li|h[1-6]|button|label|font|x|ph|g|bpt|ept';
const RULES: [LeakKind, RegExp][] = [
  ['icu', /\{\s*[\p{L}_][\p{L}\p{N}_.]*\s*,\s*(?:(?:plural|selectordinal|select|number|date|time)\s*[,}]|(?:plural|selectordinal|select)\s+(?:zero|one|two|few|many|other|=\d{1,4})\s*\{)/gu], // 2nd form: comma after the keyword missing
  ['printf', /(?<![\p{L}\p{N}%\\])%(?:\d{1,2}\$)?(?:[sd@]|\.\d{1,2}f|l{1,2}d)(?![\p{L}\p{N}])|%\(\w{1,40}\)[sd]|%\{\w{1,40}\}/gu],
  ['interpolation', /\{\{\s*[^{}\s][^{}]{0,60}\}\}|\$\{\s*[\p{L}_$][\p{L}\p{N}_$.]*\s*\}|\{\s*[\p{L}_][\p{L}\p{N}_.]{0,60}\s*\}|\{\d{1,2}\}/gu],
  ['markup', new RegExp(`</?(?:${TAGS})(?:\\s[^<>]{0,200})?\\s?/?>`, 'gi')],
  ['entity', /&(?:amp|lt|gt|quot|apos|nbsp|#\d{2,6}|#x[\da-f]{2,6});/gi],
  ['object', /\[object [A-Z][A-Za-z]{0,60}\]/g], // Object.prototype.toString output: an object rendered instead of its text
];
// ICU plural/select branches whose opening "{n, plural," was lost: two or more "key {…}" branches, one of them "other".
const BRANCH = /(?:^|[\s{}])(zero|one|two|few|many|other|=\d{1,4})\s?\{[^{}]{0,80}\}/gu;

/** Leaked tokens in `text`, by kind, each token once. A token inside a longer one of another kind ({{x}} ⊃ {x}) is not counted twice. */
export function findLeaks(text: string): Map<LeakKind, string[]> {
  const s = text.slice(0, MAX_TEXT);
  const spans: { kind: LeakKind; start: number; end: number; token: string }[] = [];
  for (const [kind, re] of RULES) for (const m of s.matchAll(re)) {
    if (!spans.some((x) => m.index < x.end && x.start < m.index + m[0].length)) spans.push({ kind, start: m.index, end: m.index + m[0].length, token: m[0] });
  }
  const branches = [...s.matchAll(BRANCH)];
  if (!spans.some((x) => x.kind === 'icu') && branches.length >= 2 && branches.some((m) => m[1] === 'other')) {
    for (const m of branches) if (!spans.some((x) => m.index < x.end && x.start < m.index + m[0].length)) spans.push({ kind: 'icu', start: m.index, end: m.index + m[0].length, token: m[0].trim() });
  }
  const out = new Map<LeakKind, string[]>();
  for (const x of spans.sort((a, b) => a.start - b.start)) {
    const list = out.get(x.kind) ?? out.set(x.kind, []).get(x.kind)!;
    if (!list.includes(x.token)) list.push(x.token);
  }
  return out;
}

export interface LeakContext extends CheckContext {
  /** True when a resource message renders `text` literally (escaped braces, a template doc): an intended literal. */
  literalText?: (locale: string, text: string) => boolean;
  /** Test seam: the in-page time budget (default 1500 ms). */
  budgetMs?: number;
}

interface Item { selector: string; where: string; text: string }
interface Empty { selector: string; tag: string }

// Runs in the page.
function collect(max: { items: number; chars: number; nodes: number; budgetMs: number }): { items: Item[]; empty: Empty[]; truncated: boolean; errors: number; leftText: number; leftElements: number } {
  const H = (globalThis as any).__l10nChecks as InPageHelpers;
  const SKIP = 'code, pre, kbd, samp, script, style, noscript, template, textarea, select, [translate="no" i], [contenteditable]:not([contenteditable=false i]), [aria-hidden="true"]';
  const visible = (el: Element) => H.analyzable(el) && el.checkVisibility();
  const items: Item[] = [];
  const seen = new Set<Element>();
  const deadline = performance.now() + max.budgetMs;
  let truncated = false, errors = 0;
  const timeLeft = () => performance.now() < deadline || !(truncated = true); // last in each loop test: set only when work was left
  const walker = H.textWalker();
  let n = walker.nextNode(), k = 0, leftText = 0, leftElements = 0;
  // Unchecked work after a cut-off, within the caps the check would have used anyway (`nodes` per loop).
  const rest = (i: number, len: number) => (truncated ? Math.max(0, Math.min(len, max.nodes) - i) : 0);
  for (; n && k < max.nodes && items.length < max.items && timeLeft(); n = walker.nextNode(), k++) {
    try {
      const p = n.parentElement ?? H.textParent(n); // text directly in a shadow root: its host
      if (!p || seen.has(p) || !/[{}%<>&[]/.test((n.nodeValue ?? '').slice(0, max.chars))) continue;
      seen.add(p);
      if (H.closest(H.textParent(n)!, SKIP) || !visible(p)) continue;
      let text = '';
      for (const c of Array.from(n.parentNode!.childNodes)) if (c.nodeType === 3) text += c.nodeValue ?? '';
      items.push({ selector: H.sel(p), where: 'text', text: text.replace(/\s+/g, ' ').trim().slice(0, max.chars) });
    } catch { errors++; /* hostile or detached node: skip */ }
  }
  if (truncated) for (; n && k < max.nodes; n = walker.nextNode(), k++) leftText++; // walking is cheap; checking is what ran out
  // Accessible names and labels a user sees or hears.
  const ATTRS = ['aria-label', 'alt', 'title', 'placeholder'];
  const ATTR_SKIP = 'code, pre, kbd, samp, script, style, noscript, template, [translate="no" i], [aria-hidden="true"]'; // a field's placeholder is visible text
  const named = H.all('[aria-label], [alt], [title], [placeholder], input[type=submit i][value], input[type=button i][value], input[type=reset i][value]');
  let i = 0;
  for (; i < named.length && i < max.nodes && items.length < 2 * max.items && timeLeft(); i++) {
    const el = named[i];
    try {
      if (H.closest(el, ATTR_SKIP) || !visible(el)) continue;
      const vals: [string, string | null][] = ATTRS.map((a) => [a, el.getAttribute(a)]);
      if (el.localName === 'input' && /^(submit|button|reset)$/i.test((el as HTMLInputElement).type)) vals.push(['value', el.getAttribute('value')]);
      for (const [where, v] of vals) if (v && /[{}%<>&[]/.test(v)) items.push({ selector: H.sel(el), where, text: v.slice(0, max.chars) });
    } catch { errors++; }
  }
  if (items.length < 2 * max.items) leftElements += rest(i, named.length);
  // Headings and controls with nothing at all in them: no text, no name, no graphic.
  const empty: Empty[] = [];
  const blank = (el: Element) => {
    if ((el.textContent ?? '').trim()) return false;
    for (const a of ['aria-label', 'title']) if (el.getAttribute(a)?.trim()) return false;
    const by = (el.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean);
    if (by.some((id) => document.getElementById(id)?.textContent?.trim())) return false;
    if (el.querySelector('img, svg, picture, canvas, video, input, select, textarea, object, embed, iframe')) return false;
    for (const x of [el, ...Array.from(el.querySelectorAll('*')).slice(0, 20)]) {
      const s = getComputedStyle(x);
      if (s.backgroundImage !== 'none' || s.maskImage !== 'none') return false;
      for (const pseudo of ['::before', '::after']) { const c = getComputedStyle(x, pseudo).content; if (c && c !== 'none' && c !== 'normal' && c !== '""') return false; }
      if (x !== el && x.getBoundingClientRect().width * x.getBoundingClientRect().height > 0) return false;
    }
    return true;
  };
  const targets = H.all('h1, h2, h3, h4, h5, h6, [role=heading], button, a[href], summary, [role=button], [role=link], [role=tab], [role=menuitem]');
  // Fields whose only label (placeholder, aria-label, <label>) came out empty.
  const fields = H.all('input:not([type]), input[type=text i], input[type=search i], input[type=email i], input[type=tel i], input[type=url i], input[type=number i], input[type=password i], textarea, select');
  for (i = 0; i < fields.length && i < max.nodes && empty.length < 50 && timeLeft(); i++) {
    const el = fields[i] as HTMLInputElement;
    try {
      if (H.closest(el, ATTR_SKIP) || !visible(el)) continue;
      const by = (el.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean).map((id) => document.getElementById(id)?.textContent ?? '');
      const names = [el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('placeholder'), ...by, ...Array.from(el.labels ?? [], (l) => l.textContent)];
      if (!names.some((n) => n?.trim())) empty.push({ selector: H.sel(el), tag: 'field' });
    } catch { errors++; }
  }
  if (empty.length < 50) leftElements += rest(i, fields.length);
  for (i = 0; i < targets.length && i < max.nodes && empty.length < 50 && timeLeft(); i++) {
    const el = targets[i];
    try {
      if (H.closest(el, SKIP) || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      const r = el.getBoundingClientRect();
      const heading = /^h[1-6]$/.test(el.localName) || el.getAttribute('role') === 'heading';
      if (r.width <= 0 || (!heading && r.height <= 0) || !blank(el)) continue;
      empty.push({ selector: H.sel(el), tag: heading ? 'heading' : el.getAttribute('role') ?? el.localName });
    } catch { errors++; }
  }
  if (empty.length < 50) leftElements += rest(i, targets.length);
  return { items, empty, truncated, errors, leftText, leftElements };
}

export const textLeakCheck: Check = {
  id: 'text-leak',
  async run(page, ctx: LeakContext) {
    await installHelpers(page);
    const { items, empty, truncated, errors, leftText, leftElements } = await page.evaluate(collect, { items: 300, chars: MAX_TEXT, nodes: 20_000, budgetMs: ctx.budgetMs ?? 1500 });
    const groups = new Map<string, { selector: string; where: string; kind: LeakKind; tokens: string[]; texts: string[] }>();
    for (const it of items) {
      if (typeof it?.selector !== 'string' || typeof it.text !== 'string' || typeof it.where !== 'string') continue;
      const leaks = findLeaks(it.text);
      if (!leaks.size || ctx.literalText?.(ctx.locale, it.text)) continue;
      for (const [kind, tokens] of leaks) {
        // One finding per element, place (text or attribute) and token kind; repeated tokens are listed once.
        const k = `${it.selector}|${it.where}|${kind}`;
        const g = groups.get(k) ?? groups.set(k, { selector: it.selector, where: it.where, kind, tokens: [], texts: [] }).get(k)!;
        for (const t of tokens) if (!g.tokens.includes(t)) g.tokens.push(t);
        if (g.texts.length < 3) g.texts.push(it.text.slice(0, 300));
      }
    }
    const shown = (g: { where: string }) => (g.where === 'text' ? 'Visible text' : `The ${g.where} attribute`);
    const leaks = [...groups.values()].map((g) => finding(page, ctx, {
      category: 'translation', subcategory: SUBCATEGORY[g.kind], method: 'deterministic', detector: DETECTOR, element: g.selector,
      fingerprintKey: `${g.where}|${g.kind}`, severity: g.where === 'text' || g.where === 'value' ? 'major' : 'minor', confidence: CONFIDENCE[g.kind],
      description: `${shown(g)} of ${g.selector} shows ${g.kind === 'markup' || g.kind === 'entity' ? 'unrendered markup' : g.kind === 'icu' ? 'unformatted ICU message syntax' : g.kind === 'object' ? 'a stringified object instead of text' : 'an unreplaced placeholder'}: ${g.tokens.slice(0, 3).map((t) => JSON.stringify(t)).join(', ')}${g.tokens.length > 3 ? ', …' : ''}.`,
      expected: 'the rendered message (values substituted, markup applied)', actual: g.tokens.slice(0, 5).join(' '),
      evidence: [{ kind: 'dom', summary: `${g.selector} ${g.where}: ${JSON.stringify(g.texts[0])}`, data: { selector: g.selector, where: g.where, tokenKind: g.kind, tokens: g.tokens.slice(0, 20), texts: g.texts } }],
    }));
    const blanks = empty.filter((e) => typeof e?.selector === 'string').map((e) => finding(page, ctx, {
      category: 'translation', subcategory: 'empty-text', method: 'deterministic', detector: DETECTOR, element: e.selector, fingerprintKey: `empty|${e.tag}`,
      // Review tier: an empty element may still be waiting for async content (no settle step yet, T20).
      severity: 'major', confidence: 0.45,
      description: `The ${e.tag} ${e.selector} is visible but has no text, no accessible name and no graphic.`,
      expected: 'a visible label or heading text', actual: '(empty)',
      evidence: [{ kind: 'dom', summary: `${e.selector}: empty ${e.tag}`, data: { selector: e.selector, element: e.tag } }],
    }));
    const cut = [
      ...(truncated ? [notChecked(page, ctx, 'html', 'leak-budget', `The text-leak check ran out of its in-page time budget: ${leftText} text node(s) and ${leftElements} labelled element(s), field(s), heading(s) or control(s) were not checked.`)] : []),
      ...(errors ? [notChecked(page, ctx, 'html', 'leak-errors', `The text-leak check skipped ${errors} element(s) that threw an error.`)] : []),
    ];
    return [...leaks, ...blanks, ...cut];
  },
};
