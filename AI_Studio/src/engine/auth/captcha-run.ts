/**
 * What a failed web run's evidence proves about the environment, not the test or the application.
 *
 * A failed web run whose page showed a captcha: the failure is the captcha, not the test or the application, so it is reported with the
 * captcha sentence (never sent to repair). Judged from the run's failure evidence: the captcha widget a person could see on the page when
 * the test failed, as the evidence helper recorded it. A captcha script or frame that only loaded (an ad or analytics script loading
 * reCAPTCHA's hidden frame) is not counted, and the requests the page made never decide it.
 */
import fs from "node:fs";
import type { TestSpec } from "../spec/schema.js";
import type { ScriptRun } from "../validation/runner.js";
import { captchaSeenMessage, type CaptchaSeen } from "./captcha.js";
import { SIGN_IN_PATH } from "./storage-state.js";

const MAX_EVIDENCE_BYTES = 2_000_000;
const KINDS = new Set(["reCAPTCHA", "hCaptcha", "Turnstile"]);

/** A failed web run's stored failure evidence (only the fields read here), or undefined. */
function failureEvidence(spec: Pick<TestSpec, "kind">, run: Pick<ScriptRun, "artifacts" | "status">): { captcha?: Partial<CaptchaSeen>; requests?: Array<{ type?: unknown; host?: unknown; path?: unknown; status?: unknown }>; signInForm?: unknown; savedSignIn?: unknown } | undefined {
    if (spec.kind !== "web" || run.status === "passed") return undefined;
    const file = run.artifacts.find((a) => a.kind === "evidence")?.path;
    if (!file) return undefined;
    try {
        if (fs.statSync(file).size > MAX_EVIDENCE_BYTES) return undefined;
        return JSON.parse(fs.readFileSync(file, "utf8")) as { captcha?: Partial<CaptchaSeen> };
    } catch {
        return undefined;
    }
}

export function captchaFinding(spec: Pick<TestSpec, "kind">, run: Pick<ScriptRun, "artifacts" | "status">): string | undefined {
    const c = failureEvidence(spec, run)?.captcha;
    if (!c || !KINDS.has(c.kind as string) || typeof c.w !== "number" || typeof c.h !== "number" || typeof c.path !== "string") return undefined;
    return captchaSeenMessage({ kind: c.kind!, w: c.w, h: c.h, inForm: c.inForm === true, ...(typeof c.form === "string" && c.form ? { form: c.form.slice(0, 60) } : {}), path: c.path.slice(0, 200) });
}

/**
 * The captcha sits in a form of the application's own page (a contact or sign-in form), so what a finished check found there is the
 * application's: its form has a field to fill in, and no refusal (400 and up: bot walls answer 403, 429 or 503) was seen for the page's address.
 * Else false, also for evidence of older scripts, which do not say: a challenge page's own faults are never the application's.
 */
export function captchaOnOwnPage(spec: Pick<TestSpec, "kind">, run: Pick<ScriptRun, "artifacts" | "status">): boolean {
    const ev = failureEvidence(spec, run);
    const at = ev?.captcha?.fields === true ? ev.captcha.path : undefined;
    return at !== undefined && !(ev!.requests ?? []).some((r) => r.type === "document" && !r.host && typeof r.status === "number" && r.status >= 400 && pathOf(String(r.path)) === at);
}

/**
 * A test that started from the project's saved sign-in and failed on a sign-in address showing a password field: the saved sign-in ran out
 * during the run. The environment, not the application: a plain failure, never a finding, never repaired.
 * A test that opens that sign-in page itself is not relabelled. Undefined otherwise.
 */
export function savedSignInRanOut(spec: Pick<TestSpec, "kind" | "steps">, ev: { signInForm?: unknown; savedSignIn?: unknown } | undefined): string | undefined {
    const at = ev?.savedSignIn === true && typeof ev.signInForm === "string" ? ev.signInForm : undefined;
    if (!at || !SIGN_IN_PATH.test(at) || spec.kind !== "web") return undefined;
    if (spec.steps.some((s) => s.action === "navigate" && pathOf(s.url) === at)) return undefined;
    return `The saved sign-in ran out during the run: this test started signed in and ended on the sign-in page (${at.slice(0, 120)}), so it says nothing about the application. If it happens again, sign in again in Settings → Sign-in (“Signed in by hand”).`;
}

/** The same, from a run's evidence file. */
export const savedSignInRanOutIn = (spec: Pick<TestSpec, "kind" | "steps">, run: Pick<ScriptRun, "artifacts" | "status">): string | undefined => savedSignInRanOut(spec, failureEvidence(spec, run));

const pathOf = (url: string): string => {
    try {
        return new URL(url, "http://x").pathname;
    } catch {
        return url;
    }
};
