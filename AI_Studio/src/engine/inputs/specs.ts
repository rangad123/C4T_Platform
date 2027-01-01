/**
 * Deterministic input-handling specs (no LLM): one "input" spec per page that has a form safe to probe
 * (see checks.ts for the rules the page-side helper applies). Also classifies a failed run as an application finding.
 */
import type { DraftSpec } from "../api/test-specs.js";
import type { Step, TestSpec } from "../spec/schema.js";
import type { AppModel, FormModel, PageModel } from "../understanding/app-model.js";
import type { ScriptRun } from "../validation/runner.js";
import { INPUT_ADVICE, INPUT_FAILURE_PREFIX, INPUT_MAX_FORMS } from "./checks.js";
import { reasonSeverity, stepFinding } from "../check-finding.js";
import { stayedStep } from "../a11y/specs.js";
import { FORMLESS_ID } from "../discovery/snapshot.js";

export interface InputGenOptions {
    maxPages: number;
    /** The user enabled tests that change data: POST forms (other than login/checkout-style ones) may be probed too. */
    allowMutating: boolean;
}

const SENSITIVE_PURPOSE = new Set<FormModel["purpose"]>(["login", "signup", "checkout"]);
const SENSITIVE_FIELD = /pass(word)?|card|cc-|cvv|cvc|security.?code|otp|one-time|ssn|iban|account.?number|\bpin\b/i;
const TEXT_TYPES = new Set(["text", "search", "email", "url", "tel", "textarea", ""]);

/** Does the crawler's model say this form can be probed under the given rules? (The page-side helper re-checks in the live page.) */
export function formIsProbeable(f: FormModel, allowMutating: boolean): boolean {
    // The check sends a <form> (checks.ts): fields outside one have no submit it can find, and the page would pass without being tried.
    // A form a tab or dialog showed (openedBy) is not there when the check loads the page.
    if (SENSITIVE_PURPOSE.has(f.purpose) || f.id === FORMLESS_ID || f.openedBy) return false;
    if (f.fields.some((x) => x.type === "password" || SENSITIVE_FIELD.test(`${x.name ?? ""} ${x.label ?? ""} ${x.placeholder ?? ""}`))) return false;
    // A file field is probed (one harmless upload) only when data changes are allowed.
    if (!f.fields.some((x) => TEXT_TYPES.has(x.type) || (allowMutating && x.type === "file"))) return false;
    const method = (f.method ?? "get").toLowerCase();
    return method === "get" || allowMutating;
}

/** One form wherever it is drawn: where it sends, how, and its fields (a form without an action sends to its own page, so differs). */
const formKey = (f: FormModel) => JSON.stringify([(f.method ?? "get").toLowerCase(), f.action ?? "", f.fields.map((x) => `${x.type}:${x.name ?? x.label ?? ""}`).sort()]);

export function generateInputSpecs(model: AppModel, opts: InputGenOptions): DraftSpec[] {
    // Pages the crawl reached while logged in would redirect a fresh browser to the login page.
    const gated = model.authentication.loggedIn ? new Set(["account", "dashboard"]) : new Set<string>();
    const seen = new Set<string>();
    const sent = new Set<string>();
    const out: DraftSpec[] = [];
    for (const page of model.pages as PageModel[]) {
        if (out.length >= opts.maxPages) break;
        if (page.type === "error" || gated.has(page.type) || (page.status !== 0 && (page.status < 200 || page.status >= 400))) continue;
        try {
            if (new URL(page.url).origin !== model.origin) continue;
        } catch {
            continue;
        }
        const path = (page.path || "/").split("#")[0]!;
        // The page's check sends its first INPUT_MAX_FORMS forms. A form an earlier page's check already sends (the header's search
        // box on every page) is the same form: a page with nothing new would spend the page budget on it and report it again.
        const probed = page.forms.filter((f) => formIsProbeable(f, opts.allowMutating)).slice(0, INPUT_MAX_FORMS).map(formKey);
        if (seen.has(path) || probed.length === 0 || probed.every((k) => sent.has(k))) continue;
        seen.add(path);
        for (const k of probed) sent.add(k);
        const name = page.title?.trim() || path;
        const steps: Step[] = [
            { action: "navigate", url: path, description: `Open ${path}` },
            // A page behind a sign-in sends a visitor to the sign-in page, whose form this check skips: the run would pass without trying a form.
            ...stayedStep(path),
            { action: "assert", check: "inputHandling", expected: opts.allowMutating ? "all" : "safe", description: "Forms handle unusual input without errors and without showing it as page markup" },
        ];
        out.push({
            title: `Forms handle unusual input safely (${path})`,
            description: `Tries harmless unusual input in the forms on "${name}" (HTML-like text, nothing, spaces, very long text, emoji, quotes) and checks the page escapes it, the server does not fail and the page does not break. ${opts.allowMutating ? "Forms that send data are included because tests that change data are enabled (a file field gets one small harmless .html file, to see whether the site serves uploads back as web pages); login, sign-up and payment forms never are." : "Only search-type forms (GET) are submitted; forms that send data are never touched."}`,
            kind: "web",
            category: "Input handling",
            type: "input",
            priority: "medium",
            preconditions: [],
            steps,
            expectedResults: ["Typed text is shown as text, not as page markup", "No server error, script error or blank page for unusual input"],
            testData: {},
            tags: ["input", "security"],
            source: { origin: "input-check" },
        });
    }
    return out;
}

/** A failed run is an application finding only when it is the check's own message (not "the page did not load"). */
export function inputFinding(spec: TestSpec, run: ScriptRun): string | undefined {
    return stepFinding(spec, run, (s) => s?.action === "assert" && s.check === "inputHandling", INPUT_FAILURE_PREFIX, () => INPUT_ADVICE);
}

/** Worst severity of an input-handling finding reason (undefined if it is not one). */
export function parseInputReason(reason: string): "high" | "medium" | "low" | undefined {
    return reasonSeverity(reason, INPUT_FAILURE_PREFIX);
}
