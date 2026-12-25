/**
 * Keyboard checks, run after the axe audit of a generated accessibility check: axe looks at the page as it stands and cannot tell whether
 * focus can move on, or whether a visitor can see where it is.
 *
 * It presses Tab, at most KEYBOARD_MAX_PRESSES times, and notes which element has focus after each press. Only Tab and Shift+Tab are
 * pressed: nothing is clicked, typed or submitted.
 *
 * Keyboard trap (WCAG 2.1.2 "No Keyboard Trap", level A): reported when focus
 *   - stays on one element for three presses of Tab, or
 *   - comes back to an element it already left without having returned to the first one or left the page, while an element focused
 *     before that loop can still take focus;
 * and Shift+Tab does not take it out either. Focus inside a modal dialog (aria-modal, or an open <dialog>) is meant to stay there and is
 * never reported; focus inside a frame is not followed. When the presses run out first, nothing is said.
 *
 * Visible focus (WCAG 2.4.7 "Focus Visible", level AA): an element looks exactly the same with focus as once focus has left it (its
 * outline, ring, border, background, text, underline, place and size, its ::before and ::after, its parent's and the parent's ::before and
 * ::after, up to six siblings, and two more ancestors), so a keyboard user
 * cannot see where they are. Read when focus moves on, so nothing is blurred or focused by the check itself.
 *
 * `KEYBOARD_HELPER_SOURCE` is plain JavaScript: the Playwright generator pastes it into scripts (../generators/playwright.ts), and
 * keyboardChecks() below runs the same text. Each result has the shape of an axe violation, so the audit's message, its finding and the
 * Accessibility outcome page treat them as more rules ("keyboard-trap", "focus-visible").
 */
import type { Page } from "@playwright/test";
import type { A11yViolationLike } from "./audit.js";

/** On a generated accessibility check: its audit also runs the keyboard checks (a11y/specs.ts a11ySpec). */
export const A11Y_KEYBOARD_TAG = "a11y-keyboard";
export const KEYBOARD_TRAP_RULE = "keyboard-trap";
export const FOCUS_VISIBLE_RULE = "focus-visible";
export const KEYBOARD_MAX_PRESSES = 100;

export const KEYBOARD_HELPER_SOURCE = String.raw`const KEYBOARD_TRAP_RULE = ${JSON.stringify(KEYBOARD_TRAP_RULE)};
const FOCUS_VISIBLE_RULE = ${JSON.stringify(FOCUS_VISIBLE_RULE)};
const KEYBOARD_MAX_PRESSES = ${KEYBOARD_MAX_PRESSES};

/** Keyboard checks (engine/a11y/keyboard.ts): axe-like violations, a trap and elements whose focus cannot be seen. Presses only Tab and Shift+Tab. */
async function keyboardChecks(page) {
    // The element with focus, as an index into a list kept on the page (so it is the same element across presses). The element focus
    // just left is compared with how it looked focused: unchanged, its focus could not be seen.
    const look = () =>
        page.evaluate(() => {
            const seen = window.__aitpFocus || (window.__aitpFocus = []);
            const unseen = window.__aitpUnseen || (window.__aitpUnseen = []);
            const KEYS = ["outlineStyle", "outlineWidth", "outlineColor", "outlineOffset", "boxShadow", "borderTopColor", "borderBottomColor", "borderLeftColor", "borderTopWidth", "borderBottomWidth", "backgroundColor", "backgroundImage", "color", "textDecorationLine", "transform", "opacity", "filter"];
            // With no outline drawn, its width, colour and offset change nothing visible (Chrome moves a link's offset on focus).
            const read = (s) => KEYS.map((k, i) => (i < 4 && s.outlineStyle === "none" ? "none" : s[k])).join("|");
            // Design systems draw the ring elsewhere: on a sibling (Material UI's outline fieldset), the parent's ::after (its underline), or
            // a wrapper higher up (:focus-within). A sibling that holds focus now is left out (null), so focus moving to it changes nothing.
            const appearance = (e) => {
                const p = e.parentElement;
                const g = p && p.parentElement;
                const up = [p, g, g && g.parentElement].filter(Boolean);
                // A ring that fades in is read once it has arrived.
                for (const x of [e, p]) for (const a of x && x.getAnimations ? x.getAnimations({ subtree: true }) : []) if (typeof CSSTransition !== "undefined" && a instanceof CSSTransition) try { a.finish(); } catch (err) { /* already gone */ }
                const r = e.getBoundingClientRect();
                const siblings = p ? [...p.children].filter((c) => c !== e).slice(0, 6) : [];
                return [
                    read(getComputedStyle(e)), read(getComputedStyle(e, "::before")), read(getComputedStyle(e, "::after")),
                    ...up.map((x) => read(getComputedStyle(x))),
                    ...(p ? [read(getComputedStyle(p, "::before")), read(getComputedStyle(p, "::after"))] : []),
                    ...siblings.map((c) => (c.matches(":focus-within") ? null : read(getComputedStyle(c)))),
                    [r.left + scrollX, r.top + scrollY, r.width, r.height].map(Math.round).join(","),
                ];
            };
            const same = (a, b) => a.length === b.length && a.every((x, i) => x === null || b[i] === null || x === b[i]);
            let el = document.activeElement;
            while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
            if (!el || el === document.body || el === document.documentElement) el = null;
            const last = window.__aitpLast;
            if (last && seen[last.at] !== el) {
                const was = seen[last.at];
                if (was && was.isConnected && same(appearance(was), last.looks) && !unseen.includes(last.at)) unseen.push(last.at);
                window.__aitpLast = undefined;
            }
            if (!el) return { at: -1 };
            let at = seen.indexOf(el);
            if (at < 0) at = seen.push(el) - 1;
            const frame = el.tagName === "IFRAME" || el.tagName === "FRAME";
            const r = el.getBoundingClientRect();
            // Only an element on the screen is judged: one with no size is not seen at all, focused or not.
            if (!frame && r.width > 0 && r.height > 0 && (!window.__aitpLast || window.__aitpLast.at !== at)) window.__aitpLast = { at, looks: appearance(el) };
            return { at, frame, modal: !!el.closest('[aria-modal="true"], dialog[open]') };
        });
    // Can any of these elements still take focus? (A loop that only lacks elements which went away is no trap.)
    const reachable = (ids) =>
        page.evaluate((ids) => ids.some((i) => {
            const el = window.__aitpFocus[i];
            if (!el || !el.isConnected || el.disabled || el.tabIndex < 0 || el.closest("[inert]")) return false;
            const style = getComputedStyle(el);
            return el.getClientRects().length > 0 && style.visibility !== "hidden" && style.display !== "none";
        }), ids);
    const describe = (ids) =>
        page.evaluate((ids) => ids.map((i) => {
            const parts = [];
            for (let e = window.__aitpFocus[i], d = 0; e && e.nodeType === 1 && d < 3; d++, e = e.parentElement) {
                if (e.id) {
                    parts.unshift("#" + CSS.escape(e.id));
                    break;
                }
                const p = e.parentElement;
                const same = p ? [...p.children].filter((c) => c.tagName === e.tagName) : [];
                parts.unshift(e.tagName.toLowerCase() + (same.length > 1 ? ":nth-of-type(" + (same.indexOf(e) + 1) + ")" : ""));
            }
            return { target: [parts.join(" > ")] };
        }), ids);
    // Focus cannot get out of these elements with Tab: a trap unless Shift+Tab leaves them.
    const trapped = async (ids) => {
        await page.keyboard.press("Shift+Tab");
        const back = await look();
        if (back.at < 0 || !ids.includes(back.at)) return null;
        // critical (high severity): a keyboard user cannot go on at all, like axe's blocking rules.
        return { id: KEYBOARD_TRAP_RULE, impact: "critical", help: "Keyboard focus cannot leave this part of the page with Tab or Shift+Tab (WCAG 2.1.2)", nodes: await describe(ids) };
    };
    const walk = async () => {
        const order = [];
        let still = 0;
        for (let i = 0; i < KEYBOARD_MAX_PRESSES; i++) {
            await page.keyboard.press("Tab");
            const f = await look();
            // Focus left the page's content (to the browser), so it can leave anything it passed.
            if (f.at < 0) return null;
            if (f.modal) return null;
            if (f.frame) {
                still = 0;
                continue;
            }
            if (f.at === order[order.length - 1]) {
                if (++still >= 2) return await trapped([f.at]);
                continue;
            }
            still = 0;
            const loop = order.indexOf(f.at);
            if (loop === 0) return null;
            if (loop > 0) return (await reachable(order.slice(0, loop))) ? await trapped(order.slice(loop)) : null;
            order.push(f.at);
        }
        return null;
    };
    try {
        await page.evaluate(() => {
            window.__aitpFocus = [];
            window.__aitpUnseen = [];
            window.__aitpLast = undefined;
            if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
        });
        const trap = await walk();
        const unseen = await page.evaluate(() => window.__aitpUnseen || []);
        const out = trap ? [trap] : [];
        if (unseen.length) out.push({ id: FOCUS_VISIBLE_RULE, impact: "serious", help: "Keyboard focus is not visible on these elements (WCAG 2.4.7)", nodes: await describe(unseen) });
        return out;
    } finally {
        await page.evaluate(() => { delete window.__aitpFocus; delete window.__aitpUnseen; delete window.__aitpLast; }).catch(() => undefined);
    }
}
`;

let runtime: ((page: Page) => Promise<A11yViolationLike[]>) | undefined;

/** The same checks, run here (tests; the generated scripts paste the source instead). */
export function keyboardChecks(page: Page): Promise<A11yViolationLike[]> {
    runtime ??= new Function(`${KEYBOARD_HELPER_SOURCE}\nreturn keyboardChecks;`)() as typeof runtime;
    return runtime!(page);
}
