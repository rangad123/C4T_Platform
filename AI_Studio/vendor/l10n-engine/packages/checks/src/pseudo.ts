// Phase 4 T25: on a page rendered with pseudo-localized resources (pseudoLocalize: every message is wrapped in [ ] and its
// ASCII letters are accented), visible text with ASCII words outside any [ ] did not come from a resource: a hard-coded
// candidate. Opt-in (extraChecks); the scan's --pseudo mode adds it. Text inside brackets (placeholder values) is not judged.
// Phase 11 T50: also the attributes aria-label, alt, placeholder and title; bracket depth resets at block boundaries.
// Phase 13 T59: also aria-description, textarea/select attributes, <select> option labels and the value attribute of
// input[type=button|submit|reset]. Text a user typed (textarea content, the .value property) is never judged.
// Phase 14 T65: also <optgroup label> (when its select is visible) and <datalist> options (when an input using it is visible).
// Phase 20 T87: a datalist counts only via inputs outside translate="no"; an option's value is judged too when it differs from the label.
// Phase 27 T117: ...unless that value looks like a data code (≤ 12 chars of A-Z, 0-9, - _ . : /).
// Phase 34 T142: ...and is not an all-caps word (4+ letters with a vowel and no digit or separator).
import type { Check, InPageHelpers } from './shared.ts';
import { finding, installHelpers } from './shared.ts';

const DETECTOR = 'checks/pseudo-hard-coded@1';

// Runs in the page. Text nodes, then the attributes aria-label, alt, placeholder and title (each value judged on its own).
function collect(max: { items: number; nodes: number }): { selector: string; text: string; attribute?: string }[] {
  const H = (globalThis as any).__l10nChecks as InPageHelpers;
  const SKIP = 'code, pre, kbd, samp, script, style, noscript, template, [translate="no" i], [aria-hidden="true"]';
  const TEXT_SKIP = `${SKIP}, textarea, select`; // textarea text is user input; option labels are judged below
  const block = (el: Element) => { // nearest ancestor that is not inline: a message never spans two blocks
    let b: Element | null = el;
    while (b?.parentElement && ['inline', 'contents'].includes(getComputedStyle(b).display)) b = b.parentElement;
    return b;
  };
  const outsideBrackets = (s: string, depth: number) => {
    let outside = '';
    for (const c of s) {
      if (c === '[') depth++;
      else if (c === ']') depth = Math.max(0, depth - 1);
      else if (!depth) outside += c;
    }
    return { outside, depth };
  };
  const show = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, 200);
  const byEl = new Map<Element, string>();
  let depth = 0; // bracket depth carried across text nodes of one block: one message may span several nodes (inline tags)
  let lastBlock: Element | null = null;
  const walker = H.textWalker();
  for (let n = walker.nextNode(), k = 0; n && k < max.nodes; n = walker.nextNode(), k++) {
    const p = n.parentElement ?? H.textParent(n); // text directly in a shadow root: its host
    if (!p || H.closest(H.textParent(n)!, TEXT_SKIP)) continue;
    const b = block(p);
    if (b !== lastBlock) { depth = 0; lastBlock = b; }
    const r = outsideBrackets(n.nodeValue ?? '', depth);
    depth = r.depth;
    if (/[A-Za-z]{2}/.test(r.outside)) byEl.set(p, `${byEl.get(p) ?? ''} ${r.outside}`);
  }
  const out: { selector: string; text: string; attribute?: string }[] = [];
  const visible = (el: Element) => { try { return H.analyzable(el) && el.checkVisibility(); } catch { return false; /* detached */ } };
  for (const [el, text] of byEl) {
    if (out.length >= max.items) break;
    if (visible(el)) out.push({ selector: H.sel(el), text: show(text) });
  }
  const hardCoded = (s: string) => /[A-Za-z]{2}/.test(outsideBrackets(s, 0).outside);
  const ATTRS = ['aria-label', 'aria-description', 'alt', 'placeholder', 'title'];
  const BUTTON = 'input:is([type=button i], [type=submit i], [type=reset i])';
  for (const el of H.all([...ATTRS.map((a) => `[${a}]`), `${BUTTON}[value]`].join(','))) {
    if (out.length >= max.items) break;
    if (H.closest(el, SKIP)) continue;
    // the value ATTRIBUTE is the author's label; the .value property may hold what a user typed
    const bad = [...ATTRS, ...(el.matches(BUTTON) ? ['value'] : [])].filter((a) => hardCoded(el.getAttribute(a) ?? ''));
    if (!bad.length || !visible(el)) continue;
    for (const a of bad) out.push({ selector: H.sel(el), text: show(el.getAttribute(a)!), attribute: a });
  }
  for (const o of H.all('select option') as HTMLOptionElement[]) { // a closed select renders no option box: judge by the select
    if (out.length >= max.items) break;
    if (o.hidden || H.closest(o, SKIP) || !hardCoded(o.label) || !visible(o.closest('select')!)) continue;
    out.push({ selector: H.sel(o), text: show(o.label), attribute: 'option' });
  }
  for (const g of H.all('select optgroup[label]') as HTMLOptGroupElement[]) {
    if (out.length >= max.items) break;
    if (g.hidden || H.closest(g, SKIP) || !hardCoded(g.label) || !visible(g.closest('select')!)) continue;
    out.push({ selector: H.sel(g), text: show(g.label), attribute: 'optgroup' });
  }
  const lists = new Set<HTMLDataListElement>(); // a datalist shared by several inputs is judged once
  for (const i of H.all('input[list]') as HTMLInputElement[]) if (i.list && !H.closest(i, SKIP) && visible(i)) lists.add(i.list);
  for (const l of lists) for (const o of l.options) {
    if (o.disabled || H.closest(o, SKIP)) continue;
    // a suggestion shows the label (label attribute, else text) and, when it differs, Chromium shows the value beside it
    const label = o.label || o.value;
    for (const text of new Set([label, o.value])) {
      if (out.length >= max.items) break;
      // T117: a data code (LON, US-NY) beside its label is not UI text. T142: an all-caps word (SAVE) is: a code has a digit
      // or separator, ≤ 3 letters, or no vowel. shortcut: a 4+ letter vowelled code (EURO) is judged; add a list if one shows up
      const code = /^[A-Z0-9_.:/-]{1,12}$/.test(text) && (/[\d_.:/-]/.test(text) || text.length <= 3 || !/[AEIOUY]/.test(text));
      if (text !== label && code) continue;
      if (hardCoded(text)) out.push({ selector: H.sel(o), text: show(text), attribute: 'option' });
    }
  }
  return out;
}

export const pseudoHardcodedCheck: Check = {
  id: 'pseudo-hard-coded',
  async run(page, ctx) {
    await installHelpers(page);
    const items = await page.evaluate(collect, { items: 300, nodes: 20_000 });
    return items.filter((it) => typeof it?.selector === 'string' && typeof it.text === 'string').map((it) => {
      const a = typeof it.attribute === 'string' ? it.attribute : undefined;
      return finding(page, ctx, {
        category: 'pseudo-localization', subcategory: 'hard-coded-candidate', method: 'pseudo', detector: DETECTOR, element: it.selector,
        fingerprintKey: a ? `${a}: ${it.text}` : it.text, severity: 'minor', confidence: 0.7,
        description: `${a === 'option' ? 'Option label' : a === 'optgroup' ? 'Option group label' : a ? `Attribute ${a}` : 'Text'} "${it.text}" stays untranslated on the pseudo-localized page: it is probably hard-coded, not loaded from a resource.`,
        expected: 'pseudo-localized text ([Ţëẋţ …])', actual: it.text,
        evidence: [{ kind: 'dom', summary: `${it.selector}${a ? ` [${a}]` : ''}: ${JSON.stringify(it.text)}`, data: { selector: it.selector, text: it.text, ...(a && { attribute: a }) } }],
      });
    });
  },
};
