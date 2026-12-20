/** Turns a recording into a canonical web spec (the platform's normal import shape: no testId, the platform assigns one). */
import { fieldKind } from "../testdata/generate.js";
import { hasSavableSteps } from "./normalise.js";
import { clip, isSecretKind, REC_LIMITS, SECRET_PLACEHOLDERS, type RecLocator, type RecStep } from "./model.js";

type SpecLocator = { by: string; role?: string; value?: string; exact?: boolean } | { ref: string };

export function toSpecLocator(l: RecLocator): { by: string; role?: string; value?: string; exact?: boolean } {
    if (l.strategy === "role") return { by: "role", role: l.value, ...(l.name !== undefined ? { value: l.name } : {}), ...(l.exact ? { exact: true } : {}) };
    return { by: l.strategy, value: l.value, ...(l.exact ? { exact: true } : {}) };
}

/** A shared element is used as it is; a concrete locator carries the frames the element was recorded in. */
const loc = (s: RecStep): SpecLocator | undefined => (s.ref ? { ref: s.ref } : s.locator ? { ...toSpecLocator(s.locator), ...(s.frame?.length ? { frame: s.frame } : {}) } : undefined);
/** The popup fields of a step, only when set (a recording without popups gives exactly the steps it gave before). */
const popupFields = (s: RecStep): Record<string, boolean> => ({ ...(s.opensPopup ? { opensPopup: true } : {}), ...(s.inPopup ? { inPopup: true } : {}) });

/** A path (same site) or the full address (another site). */
function urlForSpec(url: string, origin: string): string {
    try {
        const u = new URL(url);
        return u.origin === origin ? `${u.pathname}${u.search}${u.hash}` : url;
    } catch {
        return url;
    }
}

const SECRET_VALUES = new Set<string>(Object.values(SECRET_PLACEHOLDERS));

/** The site (origin) a step list opens that is not the start site, if any. */
export function foreignOrigins(steps: RecStep[], startUrl: string): string[] {
    const base = new URL(startUrl).origin;
    const seen = new Set<string>();
    for (const s of steps) {
        if (s.kind !== "goto" || !s.url) continue;
        try {
            const o = new URL(s.url).origin;
            if (o !== base) seen.add(o);
        } catch {
            /* a malformed address is reported by the spec check */
        }
    }
    return [...seen];
}

/** The words the recording kept about a field (its labels, hint, accessible name or test id, and the name or id of a css locator), as fieldKind reads them. */
function fieldOf(s: RecStep): { label: string; placeholder: string; name: string } {
    const ls = [s.locator, ...(s.alternatives ?? []).map((a) => a.locator)].filter((l): l is RecLocator => !!l);
    const words = (f: (l: RecLocator) => string | undefined) => ls.map(f).filter(Boolean).join(" ");
    return {
        label: words((l) => (l.strategy === "label" || l.strategy === "testId" ? l.value : l.strategy === "role" ? l.name : undefined)),
        placeholder: words((l) => (l.strategy === "placeholder" ? l.value : undefined)),
        name: words((l) => (l.strategy === "css" ? /\[name="([^"]+)"\]|^#([\w-]+)$/.exec(l.value)?.slice(1).find(Boolean) : undefined)),
    };
}

const EMAIL = /^([^\s@{}]+)@([^\s@{}]+\.[^\s@{}]+)$/;
/** A step that ends a form: a click, Enter or a page opened. */
const endsForm = (s: RecStep) => s.kind === "click" || s.kind === "goto" || (s.kind === "press" && s.value === "Enter");

/**
 * An email or user name typed into a form that makes something (a sign-up, a new user) is sent new on
 * each run, so the test is not refused "already exists" from its second run on: `jane@shop.test` becomes `jane+{{unique}}@shop.test`,
 * `jane` becomes `jane{{unique}}`. The step's words say so; typing the recorded value back in the step undoes it.
 * Left as typed: a sign-in (the form holds the address and one password and nothing else: the recorder saves that password as the
 * project's sign-in, so the address is the project's test account) and a form with that field alone (a sign-in's first page, a search,
 * a forgotten password: they look for an account that exists), and a value used so before. The same value typed or checked later in the
 * recording (a sign-in with the new account, "Welcome jane@shop.test") gets the same new value.
 * shortcut: a sign-up form with only an address and one password looks like a sign-in and is left as typed; the person can add {{unique}}.
 */
export function freshAccountValues(steps: RecStep[]): Map<string, string> {
    const fresh = new Map<string, string>();
    // Values first typed to sign in or to look something up: an account that exists, kept as typed wherever it comes again.
    const existing = new Set<string>();
    steps.forEach((s, i) => {
        const v = s.value ?? "";
        if (s.kind !== "fill" || s.secret || !v || v.includes("{{") || fresh.has(v) || existing.has(v)) return;
        const kind = fieldKind(fieldOf(s));
        const email = EMAIL.exec(v);
        const value = email && (kind === "email" || kind === "username") ? `${email[1]}+{{unique}}@${email[2]}` : kind === "username" && /^\S+$/.test(v) && !v.includes("@") ? `${v}{{unique}}` : undefined;
        if (!value) return;
        // The other fields typed in the same form (between two clicks, Enters or page opens).
        let from = i;
        while (from > 0 && !endsForm(steps[from - 1]!)) from--;
        let to = i;
        while (to < steps.length - 1 && !endsForm(steps[to + 1]!)) to++;
        const others = steps.slice(from, to + 1).filter((o, k) => o.kind === "fill" && from + k !== i);
        const signIn = others.length === 1 && others[0]!.value === SECRET_PLACEHOLDERS.password;
        if (others.length && !signIn) fresh.set(v, value);
        else existing.add(v);
    });
    return fresh;
}

/** The step's words with its new value and why (`Type "jane+{{unique}}@shop.test" into …`). */
function freshWords(describe: string, old: string, value: string): string {
    const typed = `Type "${clip(old, 60)}"`;
    if (!describe.startsWith(typed)) return describe;
    const what = old.includes("@") ? "address" : "user name";
    return clip(`Type "${clip(value, 60)}"${describe.slice(typed.length)} (a new ${what} each run: {{unique}} is replaced with a new number; type ${old} here to use the same one every time)`, REC_LIMITS.maxDescribe);
}

export function buildRecordedSpec(input: { title: string; category?: string; startUrl: string; steps: RecStep[]; recordedAt?: string }): { spec: Record<string, unknown>; problems: string[] } {
    const problems: string[] = [];
    if (!hasSavableSteps(input.steps)) problems.push("There is nothing to save yet: click through the application first.");
    const origin = new URL(input.startUrl).origin;
    const fresh = freshAccountValues(input.steps);
    const out: Array<Record<string, unknown>> = [];
    if (input.steps[0]?.kind !== "goto") out.push({ action: "navigate", url: urlForSpec(input.startUrl, origin), description: `Open ${input.startUrl}` });
    for (const s of input.steps) {
        const l = loc(s);
        const description = s.describe;
        // A secret step must carry its stand-in, never anything else.
        if (s.secret && (s.value === undefined || !SECRET_VALUES.has(s.value))) problems.push(`Step ${s.index + 1} is marked secret but holds a value; delete or re-record it.`);
        switch (s.kind) {
            case "goto":
                out.push({ action: "navigate", url: urlForSpec(s.url ?? input.startUrl, origin), description });
                break;
            case "click":
                out.push({ action: "click", locator: l, ...popupFields(s), description });
                break;
            case "fill": {
                const value = (!s.secret && fresh.get(s.value ?? "")) || s.value || "";
                out.push({ action: "fill", locator: l, value, ...popupFields(s), description: value === (s.value ?? "") ? description : freshWords(description, s.value!, value) });
                break;
            }
            case "select":
                out.push({ action: "select", locator: l, value: s.value ?? "", ...popupFields(s), description });
                break;
            case "check":
            case "uncheck":
                out.push({ action: "check", locator: l, checked: s.kind === "check", ...popupFields(s), description });
                break;
            case "press":
                out.push({ action: "press", key: s.value ?? "Enter", ...(l ? { locator: l } : {}), ...popupFields(s), description });
                break;
            case "assert":
                if (s.assert) {
                    // A check of a value made new each run checks the new one: an address anywhere in the text, a user name only as the whole value.
                    let expected = s.assert.expected;
                    let words = description;
                    for (const [old, value] of fresh) {
                        if (typeof expected !== "string" || !(old.includes("@") ? expected.includes(old) : expected === old)) continue;
                        expected = expected.replaceAll(old, value);
                        words = words.replaceAll(old, value);
                    }
                    out.push({ action: "assert", check: s.assert.check, ...(l ? { locator: l } : {}), ...(expected !== undefined ? { expected } : {}), ...popupFields(s), description: words });
                }
                break;
            case "upload":
                // Only the file name was recorded: the file itself comes from the project's test files when the test runs.
                out.push({ action: "upload", locator: l, file: s.value ?? "", ...popupFields(s), description });
                break;
            case "drag":
                if (!s.target) problems.push(`Step ${s.index + 1} has no place to drop on.`);
                else out.push({ action: "drag", locator: l, target: { ...toSpecLocator(s.target), ...(s.frame?.length ? { frame: s.frame } : {}) }, ...popupFields(s), description });
                break;
        }
        if (s.kind !== "goto" && s.kind !== "assert" && !l) problems.push(`Step ${s.index + 1} has no locator.`);
        if (s.secret && s.kind === "fill" && !isSecretKind(Object.entries(SECRET_PLACEHOLDERS).find(([, p]) => p === s.value)?.[0])) problems.push(`Step ${s.index + 1} holds an unknown secret stand-in.`);
    }
    const asserts = input.steps.filter((s) => s.kind === "assert").map((s) => s.describe);
    return {
        problems,
        spec: {
            title: input.title,
            description: `Recorded by clicking through ${origin}${input.recordedAt ? ` on ${input.recordedAt.slice(0, 10)}` : ""}.`,
            kind: "web",
            category: input.category?.trim() || "Recorded",
            type: "functional",
            priority: "medium",
            steps: out,
            expectedResults: asserts,
            tags: ["recorded"],
            source: { origin: "recorded" },
        },
    };
}
