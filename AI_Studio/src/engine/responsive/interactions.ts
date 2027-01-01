/**
 * Interaction checks at a phone or tablet size (brief §4C): the menu toggle, dropdowns, dialogs, tabs and form fields still work after the
 * layout changed. Only controls that open or switch something are pressed: never a submit button, never a button inside a form unless it
 * says type="button", so nothing is sent or changed. A press that leaves the page is undone by opening the page again.
 */
import type { Page } from "playwright";
import { FIRST_TOGGLE, SAFE, inventory, measureStable, type RawIssue } from "./detect.js";
import { stabilise } from "./settle.js";

/** `evidence`: the picture taken when the check saw the defect (the page changes after it: menus close, dialogs are dismissed). */
export type InteractionIssue = RawIssue & { steps: string[]; evidence?: string };
/** Takes the picture of a defect at the moment it is seen; undefined when none is kept. */
export type Shoot = (issue: InteractionIssue) => Promise<string | undefined>;
const shot = async (shoot: Shoot | undefined, issue: InteractionIssue): Promise<InteractionIssue> => {
    const evidence = await shoot?.(issue);
    return evidence ? { ...issue, evidence } : issue;
};
/** An id as a CSS selector: React's useId ids (":r1:") are not valid after a bare "#". */
const byId = (id: string) => `[id="${id.replace(/["\\]/g, "\\$&")}"]`;

/** Press a control by selector or nth match; true when it was pressed. Leaves `url` again if the press navigated. */
async function press(page: Page, selector: string, nth: number, url: string): Promise<boolean> {
    const loc = page.locator(selector).nth(nth);
    try {
        await loc.scrollIntoViewIfNeeded({ timeout: 2_000 });
        await loc.click({ timeout: 2_000 });
    } catch {
        return false;
    }
    await page.waitForTimeout(300);
    if (page.url().split("#")[0] !== url.split("#")[0]) {
        await page.goto(url, { waitUntil: "load" }).catch(() => undefined);
        await stabilise(page);
        return false;
    }
    return true;
}

const linksShown = async (page: Page, hrefs: readonly string[]) => {
    const now = await inventory(page);
    return { shown: now.navLinks.filter((h) => hrefs.includes(h)), toggle: now.toggle, unsure: now.toggleUnsure };
};

/**
 * Detector 10: the site navigation at this size. Desktop showed `desktopNav`; here 3 or more of those links are gone from the screen (the
 * logo's link to the home page and a sign-in link usually stay in the header). With none left on the screen a toggle must exist; a toggle
 * there must open a menu with at least one of the gone links on the screen and not covered, and close again.
 */
export async function checkNavigation(page: Page, url: string, desktopNav: readonly string[], shoot?: Shoot): Promise<InteractionIssue[]> {
    const before = await linksShown(page, desktopNav);
    const gone = desktopNav.filter((h) => !before.shown.includes(h));
    if (gone.length < 3) return [];
    // Some links still shown and no button that says menu: the others may have moved on purpose (a footer, a bottom bar), so nothing is said.
    if ((!before.toggle || before.unsure) && before.shown.length) return [];
    if (!before.toggle) {
        return [await shot(shoot, { kind: "nav-broken", name: "the site navigation", severity: "high", confidence: "high", detail: `At desktop size the page shows ${desktopNav.length} navigation links; here none is on the screen and there is no menu button to reach them.`, steps: ["Look for the site's navigation links or a menu button"] })];
    }
    const toggleSel = before.toggle === "__first-toggle__" ? FIRST_TOGGLE : before.toggle;
    const steps = [`Tap the menu button (${toggleSel === before.toggle ? toggleSel : "the first menu button"})`];
    if (!(await press(page, toggleSel, 0, url))) return [await shot(shoot, { kind: "nav-broken", selector: before.toggle === "__first-toggle__" ? undefined : before.toggle, name: "the menu button", severity: "high", confidence: "medium", detail: "The menu button could not be pressed: it is covered, off the screen or not responding.", steps })];
    let open: string[] = [];
    for (let i = 0; i < 5 && !open.length; i++) {
        open = (await linksShown(page, gone)).shown;
        if (!open.length) await page.waitForTimeout(200);
    }
    const expanded = await page.locator(toggleSel).first().getAttribute("aria-expanded").catch(() => null);
    if (!open.length) {
        return [await shot(shoot, { kind: "nav-broken", selector: before.toggle === "__first-toggle__" ? undefined : before.toggle, name: "the menu button", severity: "high", confidence: "high", detail: `After tapping the menu button no navigation link is on the screen${expanded === "true" ? " (the button says the menu is open)" : ""}: the menu does not open, or its links fall off the screen.`, steps: [...steps, "Wait a second for the menu to open", "Look for the navigation links"] })];
    }
    // Opened: the links must be tappable (detector 4 on the open menu), and the menu must close again.
    const covered = (await measureStable(page, { touch: true })).filter((i) => i.kind === "overlap" && /nav|menu|header/i.test(i.selector ?? ""));
    const issues: InteractionIssue[] = [];
    for (const c of covered) issues.push(await shot(shoot, { ...c, kind: "nav-broken", steps: [...steps, `Tap ${c.name}`] }));
    await page.keyboard.press("Escape").catch(() => undefined);
    await page.waitForTimeout(300);
    if ((await linksShown(page, gone)).shown.length) {
        await press(page, toggleSel, 0, url);
        await page.waitForTimeout(300);
        if ((await linksShown(page, gone)).shown.length) issues.push(await shot(shoot, { kind: "nav-broken", selector: before.toggle === "__first-toggle__" ? undefined : before.toggle, name: "the menu", severity: "medium", confidence: "medium", detail: "The open menu closes neither with Escape nor with its button, so it keeps covering the page.", steps: [...steps, "Press Escape", "Tap the menu button again"] }));
    }
    return issues;
}

/** Dropdowns (aria-haspopup / aria-expanded controls other than the menu): what opens must be on the screen. */
export async function checkDropdowns(page: Page, url: string, shoot?: Shoot): Promise<InteractionIssue[]> {
    const sel = `[aria-haspopup]:not([aria-haspopup=dialog])${SAFE}:not(form button:not([type=button])), button[aria-expanded=false][aria-controls]${SAFE}:not(nav button):not(header button)`;
    const issues: InteractionIssue[] = [];
    const n = Math.min(3, await page.locator(sel).count());
    for (let i = 0; i < n; i++) {
        const loc = page.locator(sel).nth(i);
        if (!(await loc.isVisible().catch(() => false))) continue;
        const name = ((await loc.getAttribute("aria-label").catch(() => null)) || (await loc.innerText().catch(() => "")) || "a dropdown").trim().slice(0, 60);
        const controls = await loc.getAttribute("aria-controls").catch(() => null);
        if (!(await press(page, sel, i, url))) continue;
        const off = await page.evaluate((id) => {
            const cw = document.documentElement.clientWidth;
            const cands = id ? [document.getElementById(id)] : Array.from(document.querySelectorAll("[role=menu],[role=listbox]"));
            for (const el of cands) {
                if (!el || !(el as HTMLElement).checkVisibility?.()) continue;
                const r = el.getBoundingClientRect();
                if (r.right > cw + 1 || r.left < -1) return { left: Math.round(r.left), right: Math.round(r.right), cw, sel: id ? `#${CSS.escape(id)}` : el.getAttribute("role") ?? "menu" };
            }
            return null;
        }, controls);
        if (off) issues.push(await shot(shoot, { kind: "offscreen", selector: off.sel.startsWith("#") ? off.sel : undefined, name: `the "${name}" dropdown`, severity: "high", confidence: "high", detail: `The "${name}" dropdown opens from ${off.left}px to ${off.right}px on a ${off.cw}px screen, so some of its choices cannot be seen or tapped.`, steps: [`Tap "${name}"`, "Look at the list that opens"] }));
        await page.keyboard.press("Escape").catch(() => undefined);
        if (controls && (await page.locator(byId(controls)).isVisible().catch(() => false))) await press(page, sel, i, url);
    }
    return issues;
}

/** A plain button that may open a dialog: its words say it opens or shows something, or the page already holds a closed dialog. */
const PLAIN_BUTTON = `button[type=button]${SAFE}:not([aria-haspopup]):not([aria-expanded]):not([role=tab]):not(nav button):not(header button), button:not([type])${SAFE}:not(form button):not([aria-haspopup]):not([aria-expanded]):not([role=tab]):not(nav button):not(header button)`;
const OPENS = /\b(open|view|details?|more|edit|terms|help|info|show|preview|filters?|settings|options|learn|read|see|change)\b/i;
/** Never pressed: words of a button that buys, sends, removes or signs out (nothing is changed by these checks). */
const CHANGES = /\b(delete|remove|buy|pay|order|checkout|log ?out|sign ?out|submit|send|save|confirm|add|subscribe|book|reset|clear)\b/i;

/** Indexes (in `PLAIN_BUTTON` matches) of the plain buttons worth pressing to find a dialog, at most `max`. */
export async function plainDialogButtons(page: Page, max: number): Promise<number[]> {
    return page.evaluate(({ sel, opens, changes, max }) => {
        const [shown] = [(el: Element) => Boolean((el as HTMLElement).checkVisibility?.()) && el.getBoundingClientRect().width > 1];
        const closedDialog = Array.from(document.querySelectorAll("dialog,[role=dialog],[aria-modal=true]")).some((d) => !shown(d));
        const out: number[] = [];
        Array.from(document.querySelectorAll(sel)).forEach((b, i) => {
            const words = `${b.getAttribute("aria-label") ?? ""} ${(b as HTMLElement).innerText ?? ""}`.trim();
            if (out.length < max && shown(b) && words && !new RegExp(changes, "i").test(words) && (closedDialog || new RegExp(opens, "i").test(words))) out.push(i);
        });
        return out;
    }, { sel: PLAIN_BUTTON, opens: OPENS.source, changes: CHANGES.source, max });
}

/** Dialogs opened by their own buttons (marked as dialog triggers, or plain buttons that may open one): detector 12 on each, then closed again. */
export async function checkDialogs(page: Page, url: string, pressPlain: boolean, shoot?: Shoot): Promise<InteractionIssue[]> {
    const marked = `[aria-haspopup=dialog]${SAFE}, [data-bs-toggle=modal]${SAFE}, [data-toggle=modal]${SAFE}, [commandfor][command=show-modal]${SAFE}`;
    const issues: InteractionIssue[] = [];
    // :visible on each: with several dialogs in the page, the first match may be a closed one.
    const dialog = "dialog[open]:visible,[role=dialog]:visible,[aria-modal=true]:visible";
    // Already open on load: detector 12 judged it with the page, and a press here would only find the same dialog.
    if (await page.locator(dialog).first().isVisible().catch(() => false)) return issues;
    const tries: Array<[string, number]> = [];
    for (let i = 0; i < Math.min(2, await page.locator(marked).count()); i++) tries.push([marked, i]);
    if (pressPlain) for (const i of await plainDialogButtons(page, 3)) tries.push([PLAIN_BUTTON, i]);
    for (const [sel, i] of tries) {
        const loc = page.locator(sel).nth(i);
        if (!(await loc.isVisible().catch(() => false))) continue;
        const name = ((await loc.getAttribute("aria-label").catch(() => null)) || (await loc.innerText().catch(() => "")) || "the dialog button").trim().slice(0, 60);
        if (!(await press(page, sel, i, url))) continue;
        const opened = await page.locator(dialog).first().waitFor({ state: "visible", timeout: 1_000 }).then(() => true).catch(() => false);
        if (!opened) continue;
        const steps = [`Tap "${name}"`, "Look at the dialog that opens"];
        for (const d of (await measureStable(page, { touch: true })).filter((x) => x.kind === "modal-overflow")) issues.push(await shot(shoot, { ...d, steps }));
        await page.keyboard.press("Escape").catch(() => undefined);
        await page.waitForTimeout(200);
        if (await page.locator(dialog).first().isVisible().catch(() => false)) {
            await page.goto(url, { waitUntil: "load" }).catch(() => undefined);
            await stabilise(page);
        }
    }
    return issues;
}

/** Tabs: every tab on the screen (or in a strip that scrolls), and a tapped tab shows its panel. */
export async function checkTabs(page: Page, url: string, shoot?: Shoot): Promise<InteractionIssue[]> {
    const facts = await page.evaluate(() => {
        const cw = document.documentElement.clientWidth;
        const list = document.querySelector("[role=tablist]");
        if (!list || !(list as HTMLElement).checkVisibility?.()) return null;
        const scrolls = /auto|scroll/.test(getComputedStyle(list).overflowX) || Array.from(document.querySelectorAll("*")).some((a) => a.contains(list) && a !== list && /auto|scroll/.test(getComputedStyle(a).overflowX));
        const tabs = Array.from(list.querySelectorAll("[role=tab]")).slice(0, 6);
        const off = tabs.filter((t) => { const r = t.getBoundingClientRect(); return r.right > cw + 1 || r.left < -1; }).map((t) => (t.textContent ?? "").trim().slice(0, 40));
        return { scrolls, off, count: tabs.length, listSel: list.id ? `#${CSS.escape(list.id)}` : undefined };
    });
    if (!facts || facts.count < 2) return [];
    const issues: InteractionIssue[] = [];
    if (facts.off.length && !facts.scrolls) issues.push(await shot(shoot, { kind: "offscreen", selector: facts.listSel, name: "the tabs", severity: "high", confidence: "high", detail: `The tab${facts.off.length > 1 ? "s" : ""} ${facts.off.map((t) => `"${t}"`).join(", ")} lie off the screen and the tab strip does not scroll, so ${facts.off.length > 1 ? "they" : "it"} cannot be opened.`, steps: ["Look at the row of tabs"] }));
    const tab = page.locator("[role=tablist] [role=tab]").nth(1);
    const label = (await tab.innerText().catch(() => "the second tab")).trim().slice(0, 40);
    const panelId = await tab.getAttribute("aria-controls").catch(() => null);
    if (panelId && (await tab.isVisible().catch(() => false)) && (await press(page, "[role=tablist] [role=tab]", 1, url))) {
        const shown = await page.locator(byId(panelId)).isVisible().catch(() => false);
        if (!shown) issues.push(await shot(shoot, { kind: "hidden-content", selector: byId(panelId), name: `the "${label}" tab`, severity: "medium", confidence: "medium", detail: `Tapping the "${label}" tab does not show its panel.`, steps: [`Tap the "${label}" tab`, "Look for its content"] }));
    }
    return issues;
}

/** Form fields: each of the first few, brought into view and focused, is on the screen and receives the tap at its centre. */
export async function checkForms(page: Page, shoot?: Shoot): Promise<InteractionIssue[]> {
    const sel = "form input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=submit]):not([type=button]), form select, form textarea";
    const issues: InteractionIssue[] = [];
    const n = Math.min(4, await page.locator(sel).count());
    for (let i = 0; i < n; i++) {
        const loc = page.locator(sel).nth(i);
        if (!(await loc.isVisible().catch(() => false))) continue;
        await loc.scrollIntoViewIfNeeded({ timeout: 2_000 }).catch(() => undefined);
        await loc.focus({ timeout: 1_000 }).catch(() => undefined);
        const r = await loc.evaluate((el) => {
            const b = el.getBoundingClientRect();
            const cw = document.documentElement.clientWidth;
            const hit = document.elementFromPoint(Math.min(Math.max(b.left + b.width / 2, 0), cw - 1), Math.min(Math.max(b.top + b.height / 2, 0), window.innerHeight - 1));
            const label = (el as HTMLInputElement).labels?.[0]?.textContent?.trim() || el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.getAttribute("name") || "a field";
            // A fixed or sticky bar over the field (a cookie banner, a bottom tab bar) is detector 5's, as in detector 4: scrolling moves the field from under it.
            let fixed = false;
            for (let a = hit; a && a !== document.documentElement && !fixed; a = a.parentElement) fixed = /fixed|sticky/.test(getComputedStyle(a).position);
            const reached = fixed || Boolean(hit && (hit === el || el.contains(hit) || Array.from(((el as HTMLInputElement).labels ?? [])).some((l) => l.contains(hit))));
            return { label: label.slice(0, 60), off: b.right > cw + 1 || b.left < -1, reached, focused: document.activeElement === el, by: hit && !reached ? (hit.id ? `#${hit.id}` : hit.tagName.toLowerCase()) : "" };
        }).catch(() => null);
        if (!r) continue;
        const steps = [`Scroll to the "${r.label}" field`, "Tap into it"];
        if (!r.reached && !r.off) issues.push(await shot(shoot, { kind: "form-unusable", name: `the "${r.label}" field`, severity: "high", confidence: "high", detail: `After scrolling to the "${r.label}" field, a tap on its centre lands on ${r.by} instead.`, steps }));
    }
    return issues;
}
