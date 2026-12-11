/**
 * Keyboard trap check (WCAG 2.1.2 "No Keyboard Trap", level A), run after the axe audit of a generated accessibility check: axe looks at
 * the page as it stands and cannot tell whether focus can move on.
 *
 * It presses Tab, at most KEYBOARD_MAX_PRESSES times, and notes which element has focus after each press. Only Tab and Shift+Tab are
 * pressed: nothing is clicked, typed or submitted. A trap is reported when focus
 *   - stays on one element for three presses of Tab, or
 *   - comes back to an element it already left without having returned to the first one or left the page, while an element focused
 *     before that loop can still take focus;
 * and Shift+Tab does not take it out either. Focus inside a modal dialog (aria-modal, or an open <dialog>) is meant to stay there and is
 * never reported; focus inside a frame is not followed. When the presses run out first, nothing is said.
 *
 * `KEYBOARD_HELPER_SOURCE` is plain JavaScript: the Playwright generator pastes it into scripts (../generators/playwright.ts), and
 * keyboardTrap() below runs the same text. The result has the shape of an axe violation, so the audit's message, its finding and the
 * Accessibility outcome page treat a trap as one more rule ("keyboard-trap").
 */
import type { Page } from "@playwright/test";
import type { A11yViolationLike } from "./audit.js";

/** On a generated accessibility check: its audit also runs the keyboard trap check (a11y/specs.ts a11ySpec). */
export const A11Y_KEYBOARD_TAG = "a11y-keyboard";
export const KEYBOARD_TRAP_RULE = "keyboard-trap";
export const KEYBOARD_MAX_PRESSES = 100;

export const KEYBOARD_HELPER_SOURCE = String.raw`const KEYBOARD_TRAP_RULE = ${JSON.stringify(KEYBOARD_TRAP_RULE)};
const KEYBOARD_MAX_PRESSES = ${KEYBOARD_MAX_PRESSES};

/** Keyboard trap check (engine/a11y/keyboard.ts): an axe-like violation, or null. Presses only Tab and Shift+Tab. */
async function keyboardTrap(page) {
    // The element with focus, as an index into a list kept on the page (so it is the same element across presses).
    const look = () =>
        page.evaluate(() => {
            const seen = window.__aitpFocus || (window.__aitpFocus = []);
            let el = document.activeElement;
            while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
            if (!el || el === document.body || el === document.documentElement) return { at: -1 };
            let at = seen.indexOf(el);
            if (at < 0) at = seen.push(el) - 1;
            return { at, frame: el.tagName === "IFRAME" || el.tagName === "FRAME", modal: !!el.closest('[aria-modal="true"], dialog[open]') };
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
        return { id: KEYBOARD_TRAP_RULE, impact: "serious", help: "Keyboard focus cannot leave this part of the page with Tab or Shift+Tab (WCAG 2.1.2)", nodes: await describe(ids) };
    };
    try {
        await page.evaluate(() => {
            window.__aitpFocus = [];
            if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
        });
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
    } finally {
        await page.evaluate(() => delete window.__aitpFocus).catch(() => undefined);
    }
}
`;

let runtime: ((page: Page) => Promise<A11yViolationLike | null>) | undefined;

/** The same check, run here (tests; the generated scripts paste the source instead). */
export function keyboardTrap(page: Page): Promise<A11yViolationLike | null> {
    runtime ??= new Function(`${KEYBOARD_HELPER_SOURCE}\nreturn keyboardTrap;`)() as typeof runtime;
    return runtime!(page);
}
