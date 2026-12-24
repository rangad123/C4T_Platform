/**
 * Which elements of a phone screen a test's locator names, judged from the device session's snapshot the way the Taqwright locators read it:
 * test id = resource id, label = accessibility label, text = visible text, placeholder = a text field's hint, role + name. CSS has no meaning on a
 * native screen and finds nothing. Used to replay a phone test on the device and to tell whether an element is really missing.
 */
import type { ScreenElement } from "../device/types.js";
import { roleOf } from "../explore/locators.js";
import type { Locator } from "../../spec/schema.js";

// The snapshot's texts have their spacing folded (device/uiautomator.ts); the case is kept, as Taqwright compares it.
const fold = (v: string) => v.replace(/\s+/g, " ").trim();

export function matchesOnScreen(loc: Locator, elements: readonly ScreenElement[]): ScreenElement[] {
    const v = fold(String(loc.value ?? ""));
    // Taqwright (and the farm runner) match the whole text, case and all; only `exact: false` (a script from a test case) matches a part.
    const same = (s: string) => (loc.exact === false ? v !== "" && fold(s).includes(v) : fold(s) === v);
    let found: ScreenElement[];
    switch (loc.by) {
        case "testId":
            found = elements.filter((e) => e.id !== "" && e.id === v);
            break;
        case "label":
            found = elements.filter((e) => fold(e.desc) === v);
            break;
        case "text":
            found = elements.filter((e) => !e.password && same(e.text));
            break;
        case "placeholder":
            found = elements.filter((e) => e.editable && same(e.text));
            break;
        case "role":
            // The name is the element's text or its accessibility label, either one.
            found = elements.filter((e) => roleOf(e.cls) === loc.role && (loc.value === undefined || fold(e.desc) === v || (!e.password && fold(e.text) === v)));
            break;
        default:
            found = [];
    }
    if (loc.nth !== undefined) {
        const one = found[loc.nth];
        return one ? [one] : [];
    }
    return found;
}

/**
 * The elements a step's locator finds the way its script does: the main locator, else the first of its fallbacks that finds any (the script's
 * `firstOf`, generators/taqwright.ts). A UiSelector or XPath fallback cannot be judged from the snapshot and is passed over.
 */
export function stepMatchesOnScreen(loc: Locator, elements: readonly ScreenElement[]): ScreenElement[] {
    const main = matchesOnScreen(loc, elements);
    if (main.length) return main;
    for (const f of loc.fallbacks ?? []) {
        if (f.by === "uiSelector" || f.by === "xpath") continue;
        const hits = matchesOnScreen({ by: f.by, value: f.value, ...(f.role ? { role: f.role } : {}), ...(f.nth !== undefined ? { nth: f.nth } : {}) }, elements);
        if (hits.length) return hits;
    }
    return [];
}
