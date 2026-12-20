// Multi-step flows composed from Actions (EXPLORATION_DESIGN.md (b) "Workflows"). Pure: the loop policy-checks and
// executes each step against the snapshot current at that step, and abandons the flow on the first denial or failure.
import type { Action } from './actions.ts';
import { inputVariants } from './inputs.ts';
import { routeKey, type PageSnapshot, type UiElement } from './state.ts';

export type WorkflowName = 'disclosure' | 'form-submit' | 'submit-vs-baseline' | 'switch-mid-flow' | 'switch-persistence';
/** `key` identifies the flow across states so the loop runs it once. */
export interface Workflow { name: WorkflowName; key: string; steps: Action[] }

const DISCLOSURE_ROLES = new Set(['tab', 'menuitem', 'menu', 'treeitem']);
// Prefer script/direction variants (they exercise rendering and round-trips); length and blank ones are the fallback.
const plain = (v: string) => v === 'empty' || v === 'whitespace' || v.startsWith('length-');

const usable = (e: UiElement) => e.visible && e.enabled;
// Input types whose format the browser validates on submit → the inputs.ts variant it accepts (non-ASCII local parts,
// localized digits and dates fail typeMismatch/badInput, so the submit never leaves the page).
const BROWSER_VALID: Record<string, string> = { email: 'email-ascii', number: 'number-plain', date: 'date-iso' };
const primary = (l: string) => l.toLowerCase().split(/[-_]/)[0];

/**
 * Every flow the snapshot offers, in a fixed order. `locales` = locales a mid-flow switch may go to. `baselineLocale`: set only
 * when a `navigate` back to the state URL restores its locale (URL strategies), enabling submit-vs-baseline. `formLocales`
 * (T14(d)): when set, the costly per-locale form flows (form-submit, submit-vs-baseline) are planned only in these locales.
 */
export function planWorkflows(s: PageSnapshot, opts: { locales: string[]; seed: number; maxSteps?: number; baselineLocale?: string; formLocales?: string[];
  /** T108: called before each page scan; it may throw to stop (the explorer's deadline). */ tick?: () => void }): Workflow[] {
  const max = Math.max(2, opts.maxSteps ?? 8);
  const route = routeKey(s.url, s.locale);
  const others = opts.locales.filter((l) => l !== s.locale);
  const other = others.length ? others[opts.seed % others.length] : undefined;
  const out: Workflow[] = [];
  const costly = !opts.formLocales || opts.formLocales.includes(s.locale);

  const disclosures = s.elements.filter((e) => usable(e) && e.href === undefined &&
    (e.tag.toLowerCase() === 'summary' || DISCLOSURE_ROLES.has(e.role)));
  if (disclosures.length) {
    out.push({ name: 'disclosure', key: `disclosure|${route}|${s.locale}`,
      steps: disclosures.slice(0, max).map((e) => ({ kind: 'click', elementId: e.id })) });
  }

  for (const f of s.forms) {
    opts.tick?.();
    // max - 2 leaves room for the locale switch and the submit.
    const fills = s.elements.filter((e) => usable(e) && e.formId === f.id && ['input', 'textarea'].includes(e.tag.toLowerCase()))
      .flatMap((e, i): Action[] => {
        // The flow tests the server side, so the browser's own constraint validation must not block the submit:
        // tick checkboxes (a required consent box is the common blocker) and give format-validated types a valid value.
        // shortcut: the snapshot has no `required`/`checked`, so every checkbox is clicked once; add them to UiElement if pre-checked boxes matter.
        if (e.inputType === 'checkbox') return [{ kind: 'click', elementId: e.id }];
        const all = inputVariants(e, s.locale, opts.seed);
        const valid = BROWSER_VALID[e.inputType ?? ''];
        const pool = valid ? all.filter((v) => v.variant === valid)
          : all.some((v) => !plain(v.variant)) ? all.filter((v) => !plain(v.variant)) : all;
        const v = pool[(opts.seed + i) % pool.length];
        return v ? [{ kind: 'fill', elementId: e.id, value: v.value, variant: v.variant }] : [];
      }).slice(0, max - 2);
    const submit: Action = { kind: 'submit', formId: f.id };
    if (costly) out.push({ name: 'form-submit', key: `form-submit|${route}|${s.locale}|${f.id}`, steps: [...fills, submit] });
    const base = opts.baselineLocale;
    if (costly && base && base !== s.locale && opts.locales.includes(base)) {
      // The same submit in the baseline locale first, so the target's post-submit text (validation messages) is compared
      // with the baseline's post-submit text. Back by navigate, not switch-locale: no locale switch with typed values.
      out.push({ name: 'submit-vs-baseline', key: `submit-vs-baseline|${route}|${s.locale}|${f.id}`,
        steps: [{ kind: 'switch-locale', locale: base }, ...fills, submit, { kind: 'navigate', url: s.url }, ...fills, submit] });
    }
    if (other && fills.length) {
      out.push({ name: 'switch-mid-flow', key: `switch-mid-flow|${route}|${f.id}`,
        steps: [...fills, { kind: 'switch-locale', locale: other }, submit] });
    }
  }

  if (other) {
    const nav = s.elements.find((e) => usable(e) && e.inNav && e.href !== undefined);
    // Choose the way a user does, with the app's own language link when there is one; only then can the app be expected
    // to remember the choice when the user comes back to the site root (the locale-neutral entry point).
    const own = (s.localeLinks ?? []).filter((l) => primary(l.locale) === primary(other))
      .map((l) => s.elements.find((e) => usable(e) && e.selector === l.selector && e.href !== undefined)).find(Boolean);
    out.push({ name: 'switch-persistence', key: `switch-persistence|${route}`,
      steps: [own ? { kind: 'click', elementId: own.id } : { kind: 'switch-locale', locale: other }, { kind: 'reload' },
        ...(nav ? [{ kind: 'click', elementId: nav.id } as Action] : []),
        ...(own ? [{ kind: 'navigate', url: new URL('/', s.url).href } as Action] : [])] });
  }
  return out;
}
