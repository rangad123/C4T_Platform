/**
 * Spec → Playwright Test (web).
 *
 * The action→Playwright mapping is adapted from autospec (MIT, Copyright (c) 2024 Zach Blume —
 * src/reporter.ts `actionToPlaywright`) but is driven by the canonical spec instead of a recorded
 * trace, adds real assertions (autospec's replay files contain none), wraps every step in
 * `test.step` so the validator can pinpoint the failing step, and keeps secrets out of the file.
 */
import { riskyGateLine, riskyKindOf, sessionEndLine } from "../validation/risky.js";
import { KNOWN_BUG_FAILURE } from "./types.js";
import { A11Y_ALL_RULES_PREFIX, A11Y_ALL_RULES_TAG, A11Y_FAILURE_PREFIX, A11Y_NEEDS_REVIEW_PREFIX, A11Y_PHONE_HELPER_SOURCE, A11Y_MAX_RULES, A11Y_MAX_TARGETS, a11yThreshold, WCAG_TAGS } from "../a11y/audit.js";
import { A11Y_KEYBOARD_TAG, KEYBOARD_HELPER_SOURCE } from "../a11y/keyboard.js";
import { EVIDENCE_HELPER_SOURCE } from "../evidence/capture.js";
import { CLEANUP_HELPER_SOURCE, deleteOperationsOfSpec, mergeOperations, retagSteps, RUN_TAG, RUN_TAG_KEY, runTagOf, webCleanupScriptSource } from "../cleanup/helper.js";
import { HEALTH_HELPER_SOURCE, isHealthCheck } from "../health/checks.js";
import { checkedPath, JOURNEY_END_TAG } from "../a11y/specs.js";
import { ACCESS_HELPER_SOURCE, CONTINUE_AS_HELPER_SOURCE } from "../identity/access.js";
import { SAVED_SIGN_IN_TAG } from "../identity/signed-in.js";
import { TOTP_HELPER_SOURCE, usesTotp } from "../identity/totp.js";

/** The access helper signs in as another test account: for an access check, and for the continueAs step. */
const signsInAsAccount = (spec: TestSpec) => spec.steps.some((s) => (s.action === "assert" && s.check === "accessDenied") || s.action === "continueAs");
/** Scripts that sign in with a one-time code carry the TOTP helper: ones that use {{credentials.totp}}, and access checks (which sign in as accounts). */
const needsTotp = (spec: TestSpec) => usesTotp(JSON.stringify(spec)) || signsInAsAccount(spec);
import { INPUT_HELPER_SOURCE } from "../inputs/checks.js";
import { VISION_HELPER_SOURCE } from "../vision/capture.js";
import { SETTLE_HELPER_SOURCE } from "../responsive/settle.js";
import { PERF_HELPER_SOURCE, PERF_TEST_TIMEOUT_MS } from "../performance/checks.js";
import { assertCredentialsStayHome, CREDENTIAL_ORIGIN_HELPER_SOURCE, specUsesCredentials, stepUsesCredentials } from "../spec/credential-origin.js";
import { RUN_ADDRESS_HELPER_SOURCE, RUN_ADDRESS_IMPORT } from "../spec/run-address.js";
import { describeStep, type Step, type TestSpec } from "../spec/schema.js";
import type { RenderContext, RenderedScript, ScriptGenerator } from "./types.js";
import {
    dataDeclaration,
    dataRowsFor,
    dataSetDeclaration,
    ROW_SETUP,
    rowTitle,
    expr,
    fileHeader,
    lit,
    actionLocatorCall,
    isLabelField,
    locatorCall,
    regexFromText,
    scriptFilename,
} from "./render-utils.js";
import { maxDiffPixels, snapshotName } from "../visual/baseline.js";
import { MAIN_PAGE_ONLY_CHECKS, POPUP_SETUP, UPLOAD_HELPER_SOURCE, usesPopups } from "../web/pages.js";
import { CLEANUP_IMPORTS, RISKY_FS_IMPORT, TOTP_IMPORT, UPLOAD_IMPORTS } from "./node-imports.js";
import { EMAIL_HELPER_SOURCE, renderEmailStep, usesEmail } from "../auth/email-step.js";
import { DIALOG_HELPER_SOURCE, DOWNLOAD_HELPER_SOURCE, overlayHelperSource, overlayRules } from "../web/interruptions.js";
import { renderClock, renderCondition, renderPinnedTime } from "../web/conditions.js";
import { RELATION_HELPER_SOURCE } from "../validation/relation.js";
import { DB_CHECK_HELPER_SOURCE, dbCheckVars, isAbsenceCheck, parseDbCheck } from "../database/checks.js";
import { classPattern, isItemTextCheck, isShownTextCheck, ITEM_TEXT_HELPER_SOURCE, KEPT_CALL_HELPER_SOURCE, needsPlaywrightLine, newerPlaywrightNeeded, REMEMBER_HELPER_SOURCE, SOFT_CHECKS, urlPatternRegex, webRequestHelperSource, webRequestProblems } from "../web/checks.js";
import { ignoresHttpsErrors, jsonExpr, recordExpr } from "./api.js";
import { LABEL_FIELD_HELPER_SOURCE, nearbyTargets, type FieldClue } from "../web/label-fallback.js";

/** Steps that act on an element (type, click, pick...): a label locator there goes through labelledField (render-utils actionLocatorCall). */
const ACTS_ON = new Set<Step["action"]>(["click", "upload", "download", "drag", "fill", "select", "check", "press", "hover", "remember"]);
const usesLabelField = (spec: TestSpec) => spec.steps.some((s) => ACTS_ON.has(s.action) && [("locator" in s ? s.locator : undefined), (s.action === "drag" ? s.target : undefined)].some((l) => l && isLabelField(l)));

const isResponseWait = (s: Step | undefined) => s?.action === "wait" && s.until === "response";
const isRelation = (s: Step) => s.action === "assertResponse" && s.check === "relation";
/** `data[name] = capture(last, ...)` lines of a step's extract (a request's or a kept response's). */
export const captures = (extract?: Record<string, string>) => Object.entries(extract ?? {}).map(([name, path]) => `\n        data[${lit(name)}] = capture(last, ${lit(name)}, ${lit(path)});`).join("");
/** A relation check in a script (web or API): judged by the pasted checker against the latest answer and the test's values. */
export const relationCall = (step: Extract<Step, { action: "assertResponse" }>) => {
    if (!step.expression) throw new Error("A relation check needs its expression");
    return `relationAssert(${lit(step.expression)}, last?.json, data, ${step.source === undefined ? "undefined" : lit(step.source)});`;
};
const isDbCheck = (s: Step): s is Extract<Step, { action: "assertResponse" }> => s.action === "assertResponse" && s.check === "dbCheck";
/** A database check in a script (web or API): its name and the test values it uses go to the run's database check service (database/checks.ts). */
export const dbCheckCall = (step: Extract<Step, { action: "assertResponse" }>) => {
    const name = step.name ?? "";
    parseDbCheck(name); // a name outside the forms is refused here, with the forms
    const vars = dbCheckVars(name).map((v) => `${lit(v)}: ${expr(`{{${v}}}`)}`);
    return `await dbAssert(${lit(name)}, { ${vars.join(", ")} }, dbBefore, ${lit(step.source ?? "")});`;
};
/** The helper and the first line of a test with database checks: the absence checks are read before its first step. */
export const dbCheckSetup = (steps: readonly Step[]): { helper: string; start: string } => {
    const db = steps.filter(isDbCheck);
    if (!db.length) return { helper: "", start: "" };
    const before = [...new Set(db.map((s) => s.name ?? "").filter(isAbsenceCheck))];
    return { helper: `\n${DB_CHECK_HELPER_SOURCE}`, start: `    const dbBefore = await dbBaseline(${JSON.stringify(before)});\n` };
};
/** The final outcome checks of a test (the asserts after its last other step) that run as soft assertions: every one is tried, the first failure is reported. */
function softOutcomeChecks(steps: readonly Step[]): Set<number> {
    const last = steps.findLastIndex((s) => s.action !== "assert");
    const soft = steps.flatMap((s, i) => (i > last && s.action === "assert" && SOFT_CHECKS.has(s.check) ? [i] : []));
    // One check gains nothing from being soft: such scripts read exactly as before.
    return new Set(soft.length >= 2 ? soft : []);
}

function renderStep(step: Step, snapshotName: string, index = 0, softMessage?: string, near: readonly FieldClue[] = [], settle = true): string {
    const L = (l: Parameters<typeof locatorCall>[1]) => locatorCall("page", l);
    const A = (l: Parameters<typeof locatorCall>[1]) => actionLocatorCall("page", l, near);
    switch (step.action) {
        case "navigate":
            return `await page.goto(await allowedAddress(${expr(step.url)}, BASE_URL));`;
        case "back":
            return "await page.goBack();";
        case "click":
            // A click that opens a popup or a new tab: wait for it while clicking, then later "in the popup" steps work in it.
            return step.opensPopup
                ? `popup = (await Promise.all([page.waitForEvent("popup"), ${A(step.locator)}.click()]))[0];\n        await popup.waitForLoadState("domcontentloaded");`
                : `await ${A(step.locator)}.click();`;
        case "upload":
            return `await uploadTestFile(page, ${A(step.locator)}, ${lit(step.file)}${step.drop ? ", true" : ""});`;
        case "dialog":
            // Armed before the step that opens the dialog; that step checks it appeared (see dialogCheck in render()).
            return `dialogPending = armDialog(page, ${lit(step.response)}${step.promptText !== undefined ? `, ${expr(step.promptText)}` : ""});\n        dialogExpected = ${step.message !== undefined ? expr(step.message) : '""'};`;
        case "download":
            return `await downloadChecked(page, ${A(step.locator)}, ${step.filename !== undefined ? expr(step.filename) : '""'});`;
        case "drag":
            // dragTo moves the pointer the way a person does, which fires the HTML5 drag events (dragstart, dragover, drop).
            return `await ${A(step.locator)}.dragTo(${A(step.target)});`;
        case "fill":
            return `await ${A(step.locator)}.fill(${expr(step.value)});`;
        case "select":
            return `await ${A(step.locator)}.selectOption(${expr(step.value)});`;
        case "check":
            return `await ${A(step.locator)}.setChecked(${step.checked});`;
        case "press":
            return step.locator
                ? `await ${A(step.locator)}.press(${lit(step.key)});`
                : `await page.keyboard.press(${lit(step.key)});`;
        case "hover":
            return `await ${A(step.locator)}.hover();`;
        case "wait":
            if (step.until === "url") return `await page.waitForURL(${regexFromText(step.value ?? "")});`;
            // Listened for from the step before (see render()), so a response that came while that step ran is not missed.
            if (step.until === "response") {
                // With extract the answer is kept as the latest one (what the next response check judges) and its values captured.
                // (read the moment it arrives, see render(), so a page that moves on right after cannot take the body away).
                const keep = step.extract ? `\n        last = seen as WebCall;${captures(step.extract)}` : "";
                return `const seen = await responseWaits[${index}];
        if (seen instanceof Error) throw seen;${keep}`;
            }
            if (step.until) {
                if (!step.locator) throw new Error(`Waiting until an element is ${step.until} needs the element (a locator)`);
                return `await ${L(step.locator)}.waitFor({ state: ${lit(step.until)} });`;
            }
            return `await page.waitForTimeout(${step.ms});`;
        case "remember":
            return `data[${lit(step.name)}] = ${step.from === "value" ? `await ${A(step.locator)}.inputValue()` : `(await ${A(step.locator)}.innerText()).replace(/\\s+/g, " ").trim()`};`;
        case "assert":
            return renderAssert(step, snapshotName, softMessage, settle);
        case "request": {
            // Through the page's request context: the browser's cookies for that site go with it (see ../web/checks.ts).
            return `last = await webRequest(page, ${lit(step.method)}, ${expr(step.path)}, { query: ${recordExpr(step.query)}, headers: ${recordExpr(step.headers)}, body: ${step.body === undefined ? "undefined" : jsonExpr(step.body)} });${captures(step.extract)}`;
        }
        case "assertResponse": {
            const text = expr(String(step.expected ?? ""));
            switch (step.check) {
                case "status":
                    return `expect(last.status).toBe(${Number(step.expected)});`;
                case "statusClass":
                    return `expect(Math.floor(last.status / 100)).toBe(${Number(String(step.expected).charAt(0))});`;
                case "statusBelow":
                    return `expect(last.status).toBeLessThan(${Number(step.expected)});`;
                case "jsonPath":
                    return step.expected === undefined ? `expect(at(last.json, ${lit(step.path ?? "")})).toBeDefined();` : `expect(String(at(last.json, ${lit(step.path ?? "")}))).toBe(${text});`;
                case "jsonType":
                    return `expect(typeOf(${step.path ? `at(last.json, ${lit(step.path)})` : "last.json"})).toBe(${lit(String(step.expected))});`;
                case "header":
                    return `expect(last.headers[${lit((step.path ?? "").toLowerCase())}] ?? "").toContain(${text});`;
                case "bodyContains":
                    return `expect(last.text).toContain(${text});`;
                case "bodyNotContains":
                    return `expect(last.text).not.toContain(${text});`;
                case "relation":
                    return relationCall(step);
                case "dbCheck":
                    return dbCheckCall(step);
                default:
                    throw new Error(`The response check "${step.check}" runs in API tests only`);
            }
        }
        case "launchApp":
        case "closeApp":
            throw new Error(`Step "${step.action}" is for Windows desktop tests and cannot be rendered by the Playwright web generator`);
        case "useBlock":
            // Reusable steps are expanded before rendering (see ../blocks/expand.ts); seeing one here is a bug in the caller.
            throw new Error(`The reusable steps “${step.block}” were not expanded before the script was rendered`);
        case "email":
            // Emailed codes and magic links: the platform reads the test mailbox and answers the script (see ../auth/email-step.ts).
            return renderEmailStep(step, L, expr, lit);
        case "continueAs":
            // Each sign-in takes part of the test's time: one that runs out would look like the application's fault.
            return `test.setTimeout(Math.max(test.info().timeout, 180_000));\n        await continueAs(page, BASE_URL, ${lit(step.account)});`;
        case "clock":
            return renderClock(step);
        case "condition":
            return renderCondition(step);
    }
}

const checksAbsence = (s: Step): boolean => s.action === "assert" && (s.check === "hidden" || s.check === "notText" || (s.check === "count" && Number(s.expected ?? 0) === 0));
/** An absence check after another one in the same window, with only checks between: that one already waited (a page that polls never goes idle). */
function settledBefore(steps: readonly Step[], i: number): boolean {
    const inPopup = (s: Step) => "inPopup" in s && s.inPopup === true;
    for (let j = i - 1; j >= 0 && steps[j]!.action === "assert" && inPopup(steps[j]!) === inPopup(steps[i]!); j--) if (checksAbsence(steps[j]!)) return true;
    return false;
}

const RUN_TAG_MARK = "{{runTag}}";
/** A pattern written from text holding the run tag (render() puts {{runTag}} there, which the pattern escapes): the tag goes in when the script runs. */
function taggedRegex(re: RegExp): string {
    const parts = re.source.split(String.raw`\{\{runTag\}\}`);
    return parts.length === 1 ? re.toString() : `new RegExp(${parts.map(lit).join(" + RUN_TAG + ")}, ${lit(re.flags)})`;
}

function renderAssert(step: Extract<Step, { action: "assert" }>, snapshotName: string, softMessage?: string, settle = true): string {
    // A final outcome check runs soft (the test goes on to the next check; the step still reports its failure) and names its step.
    const E = (t: string) => (softMessage !== undefined ? `expect.soft(${t}, ${lit(softMessage)})` : `expect(${t})`);
    const target = step.locator
        ? `${locatorCall("page", step.locator)}${isShownTextCheck(step) ? ".first()" : ""}`
        : step.expected !== undefined && (step.check === "visible" || step.check === "hidden")
          ? `page.getByText(${expr(String(step.expected))})`
          : `page.locator("body")`;
    const exp = step.expected !== undefined ? expr(String(step.expected)) : '""';
    // A whole row or list item, read as its accessible name, as the writer read it (web/checks.ts isItemTextCheck).
    if (isItemTextCheck(step)) {
        const want = `String(${exp}).replace(/\\s+/g, " ").trim()`;
        return `await ${E(`await itemText(${target}, ${want}, ${step.check === "exactText"})`)}.${step.check === "exactText" ? "toBe" : "toContain"}(${want});`;
    }
    // A check that something is absent passes the moment it first looks: the page's own requests answer first (at most 5 s), as the
    // health and accessibility checks wait, or a slow page passes it before it shows the bug. Once after an action (settledBefore).
    const settled = settle ? `await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => undefined);\n        ` : "";
    switch (step.check) {
        case "visible":
            return `await ${E(target)}.toBeVisible();`;
        case "hidden":
            return `${settled}await ${E(target)}.toBeHidden();`;
        case "enabled":
            return `await ${E(target)}.toBeEnabled();`;
        case "disabled":
            return `await ${E(target)}.toBeDisabled();`;
        case "text":
            return `await ${E(target)}.toContainText(${exp});`;
        case "value":
            return `await ${E(target)}.toHaveValue(${exp});`;
        case "count":
            return `${Number(step.expected ?? 0) === 0 ? settled : ""}await ${E(target)}.toHaveCount(${Number(step.expected ?? 0)});`;
        case "url":
            return `await ${E("page")}.toHaveURL(${regexFromText(step.expected ?? "")});`;
        case "title":
            return `await ${E("page")}.toHaveTitle(${regexFromText(step.expected ?? "")});`;
        case "checked":
            return `await ${E(target)}.toBeChecked();`;
        case "unchecked":
            return `await ${E(target)}.toBeChecked({ checked: false });`;
        case "focused":
            return `await ${E(target)}.toBeFocused();`;
        case "editable":
            return `await ${E(target)}.toBeEditable();`;
        case "inViewport":
            return `await ${E(target)}.toBeInViewport();`;
        case "attribute":
            if (!step.name) throw new Error('The check "attribute" needs the attribute name');
            return `await ${E(target)}.toHaveAttribute(${lit(step.name)}${step.expected !== undefined ? `, ${exp}` : ""});`;
        case "class":
            // toHaveClass with a whole-word pattern (Playwright 1.20) instead of toContainClass (1.52): downloaded projects run older versions too.
            return `await ${E(target)}.toHaveClass(${taggedRegex(classPattern(String(step.expected ?? "")))});`;
        case "css":
            if (!step.name) throw new Error('The check "css" needs the CSS property name');
            return `await ${E(target)}.toHaveCSS(${lit(step.name)}, ${exp});`;
        case "accessibleName":
            return `await ${E(target)}.toHaveAccessibleName(${exp});`;
        case "accessibleErrorMessage":
            return `await ${E(target)}.toHaveAccessibleErrorMessage(${regexFromText(step.expected ?? "")});`;
        case "exactText":
            return `await ${E(target)}.toHaveText(${exp});`;
        case "notText":
            return `${settled}await ${E(target)}.not.toContainText(${exp});`;
        case "urlPattern":
            // Placeholders are not read in a pattern, the run tag aside: it is matched as written.
            return `await ${E("page")}.toHaveURL(${taggedRegex(urlPatternRegex(String(step.expected ?? "")))});`;
        case "ariaSnapshot":
            // The template is matched as written ({{...}} is not read inside it, the run tag aside).
            return `await ${E(target)}.toMatchAriaSnapshot(${String(step.expected ?? "").split(RUN_TAG_MARK).map(lit).join(" + RUN_TAG + ")});`;
        case "remembered": {
            const kept = `recalled(${lit(step.name ?? "")})`;
            if (step.compare === "greater" || step.compare === "less") {
                return `await expect.poll(async () => numberIn(await ${target}.innerText()), { message: ${lit(describeStep(step))} }).${step.compare === "greater" ? "toBeGreaterThan" : "toBeLessThan"}(numberIn(${kept}));`;
            }
            return `await ${E(target)}.${step.compare === "contains" ? "toContainText" : "toHaveText"}(${kept});`;
        }
        case "a11y": {
            // axe only takes CSS selectors: a plain css locator is passed through; any other
            // strategy (or css + nth) is resolved by Playwright and tagged inside a11yAudit().
            const threshold = lit(a11yThreshold(step.expected));
            const l = step.locator;
            if (!l) return `await a11yAudit(page, ${threshold});`;
            const scope = l.by === "css" && l.nth === undefined ? expr(l.value ?? "") : locatorCall("page", l);
            return `await a11yAudit(page, ${threshold}, ${scope});`;
        }
        case "noConsoleErrors":
        case "noFailedRequests":
        case "noBrokenLinks":
        case "noMixedContent":
        case "pageBasics":
            // `health` is the collector installed at the top of the test (see render()). The link check may open up to 15 pages of a
            // single-page app to see whether they say "not found", so the default 60 s test limit is not enough for it.
            return `${step.check === "noBrokenLinks" ? "test.setTimeout(Math.max(test.info().timeout, 120_000));\n        " : ""}await healthAssert(page, health, ${lit(step.check)});`;
        case "accessDenied":
            // Probing signs in as another account, so the default 60 s test limit is not enough.
            return `test.setTimeout(120_000);\n        await allowedAddress(JSON.parse(${lit(typeof step.expected === "string" ? step.expected : "{}")}).path, BASE_URL);\n        await accessAssert(page, BASE_URL, ${lit(typeof step.expected === "string" ? step.expected : "{}")});`;
        case "looksRight": {
            // No model call in a script (it would need secrets): the script only saves the screenshot, and the platform judges it
            // after the run (see ../vision/judge.ts). The step number comes from the snapshot name ("WEB-001-3.png" = step 3).
            const index = Number(/-(\d+)\.png$/.exec(snapshotName)?.[1] ?? 1) - 1;
            const scope = step.locator ? locatorCall("page", step.locator) : "undefined";
            return `// AI judgement ("looks right"): this only saves a screenshot. The model that judges it runs inside the platform.\n        await visionCapture(page, test.info(), ${index}, ${lit(typeof step.expected === "string" ? step.expected : "")}, ${scope});`;
        }
        case "inputHandling":
            // Probing reloads the page for every try, so the default 60 s test limit is not enough.
            return `test.setTimeout(180_000);\n        await inputAssert(page, ${lit(typeof step.expected === "string" ? step.expected : "safe")});`;
        case "pageSpeed":
            // The measured values are attached to the run: that is the speed history. Three fresh loads may each take their own 60 s: in
            // the default 60 s test limit a page that loads in 12 s ran out of time and was "not measured" instead of reported as slow.
            return `test.setTimeout(Math.max(test.info().timeout, ${PERF_TEST_TIMEOUT_MS}));\n        await pageSpeedAssert(page, ${lit(typeof step.expected === "string" ? step.expected : "")}, (name, body) => test.info().attach(name, { body, contentType: "application/json" }));`;
        case "screenshot": {
            // Compared with the approved baseline the validator places at __baselines__/<snapshotName>.
            const target = step.locator ? locatorCall("page", step.locator) : "page";
            const opts = `{ animations: "disabled", caret: "hide", maxDiffPixels: ${maxDiffPixels(step.expected)}${step.locator ? "" : ", fullPage: true"} }`;
            return `await expect(${target}).toHaveScreenshot(${lit(snapshotName)}, ${opts});`;
        }
    }
}

/**
 * Self-contained axe-core audit emitted into scripts that contain an a11y step. Mirrors
 * runA11yAudit/formatA11yViolations in ../a11y/audit.ts (same tags, threshold and message);
 * tests/engine/checks/a11y.test.ts checks the two produce identical failure messages. `allRules` (A11Y_ALL_RULES_TAG): it also attaches every rule
 * found, at every impact, as the run's notes (formatA11yAllRules), passed or failed. `keyboard` (A11Y_KEYBOARD_TAG): a whole-page audit
 * also runs the keyboard checks (../a11y/keyboard.ts), whose results join the violations.
 */
const a11yHelper = (allRules: boolean, keyboard: boolean) => `const A11Y_IMPACTS = ["minor", "moderate", "serious", "critical"];
const A11Y_ALL_RULES = ${allRules};
${A11Y_PHONE_HELPER_SOURCE}
${keyboard ? KEYBOARD_HELPER_SOURCE : ""}
/** axe-core audit, WCAG 2.0/2.1 A + AA. Fails on violations at or above \`minImpact\`. */
async function a11yAudit(page: Page, minImpact: string, scope?: string | Locator): Promise<void> {
    await page.waitForLoadState("load");
    // A single-page app fills the page after "load": audit what it renders.
    await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => undefined);
    // Scroll-revealed sections shown, fades finished: judged as a visitor ends up seeing them.
    await settleForCheck(page);
    const builder = new AxeBuilder({ page }).withTags(${JSON.stringify(WCAG_TAGS)});
    if (typeof scope === "string") {
        await page.locator(scope).first().waitFor({ state: "attached" });
        builder.include(scope);
    } else if (scope) {
        // axe only understands CSS selectors: tag the element Playwright resolved, then include it.
        const mark = "a11y-" + Math.random().toString(36).slice(2, 10);
        await scope.first().evaluate((el, m) => el.setAttribute("data-a11y-scope", m), mark);
        builder.include(\`[data-a11y-scope="\${mark}"]\`);
    }
    const audited = await builder.analyze();
    const incomplete = audited.incomplete;
    // A whole page is also audited at a phone's width (../a11y/audit.ts A11Y_PHONE_HELPER_SOURCE).
    const violations: typeof audited.violations = scope ? audited.violations : await a11yAtPhoneWidth(page, audited.violations, async () => (await new AxeBuilder({ page }).withTags(${JSON.stringify(WCAG_TAGS)}).analyze()).violations, settleForCheck);${
        // A generated check of the whole page also tabs through it (a11y/keyboard.ts): a trap and focus that cannot be seen are more rules.
        keyboard ? "\n    if (!scope) (violations as unknown[]).push(...(await keyboardChecks(page)));" : ""
    }
    const rank = (i?: string | null) => Math.max(0, A11Y_IMPACTS.indexOf(i ?? "minor"));
    const clip = (s: string, n: number) => {
        const t = s.replace(/\\s+/g, " ").trim();
        return t.length > n ? t.slice(0, n - 3) + "..." : t;
    };
    const line = (v: (typeof violations)[number]) => {
        const targets = v.nodes
            .slice(0, ${A11Y_MAX_TARGETS})
            .map((n) => clip((n.target as unknown[]).map((t) => (Array.isArray(t) ? t.join(" >> ") : String(t))).join(" >> "), 60));
        const more = v.nodes.length > ${A11Y_MAX_TARGETS} ? ", ..." : "";
        const count = \`\${v.nodes.length} node\${v.nodes.length === 1 ? "" : "s"}\`;
        return \`- \${v.id} [\${v.impact ?? "minor"}]: \${clip(v.help, 100)} (\${count}: \${targets.join(", ")}\${more})\`;
    };
    if (A11Y_ALL_RULES && (violations.length || incomplete.length)) {
        const lines = (vs: typeof violations) => [...vs].sort((a, b) => rank(b.impact) - rank(a.impact)).map(line);
        const review = incomplete.length ? [${JSON.stringify(A11Y_NEEDS_REVIEW_PREFIX)}, ...lines(incomplete)] : [];
        await test.info().attach("notes", { body: JSON.stringify([${JSON.stringify(A11Y_ALL_RULES_PREFIX)}, ...lines(violations), ...review]), contentType: "application/json" });
    }
    const failing = violations.filter((v) => rank(v.impact) >= rank(minImpact)).sort((a, b) => rank(b.impact) - rank(a.impact));
    if (failing.length === 0) return;
    const lines = failing.slice(0, ${A11Y_MAX_RULES}).map(line);
    if (failing.length > ${A11Y_MAX_RULES}) lines.push(\`- ...and \${failing.length - ${A11Y_MAX_RULES}} more rule(s)\`);
    const n = failing.length;
    throw new Error(\`${A11Y_FAILURE_PREFIX} \${n} WCAG rule\${n === 1 ? "" : "s"} violated at "\${minImpact}" impact or above\\n\${lines.join("\\n")}\`);
}
`;

/** The test's details (tags, and annotations naming its scenario and requirements) as source text. Shared with the API generator. */
export function testDetails(spec: TestSpec): string {
    const annotation = [
        ...(spec.source.scenarioId ? [{ type: "scenario", description: spec.source.scenarioId }] : []),
        ...(spec.source.requirements ?? []).slice(0, 20).map((r) => ({ type: "requirement", description: r.slice(0, 200) })),
    ];
    return `{ tag: ${JSON.stringify(spec.tags.map((t) => `@${t}`))}${annotation.length ? `, annotation: ${JSON.stringify(annotation)}` : ""} }`;
}

/** First line of the test body for a test linked to an open bug: Playwright expects it to fail, and a pass says the bug seems fixed. */
export function knownBugLine(spec: TestSpec, ctx: RenderContext): string {
    const bug = ctx.knownBugs?.[spec.testId];
    if (!bug) return "";
    const failures = ctx.knownBugFailures?.[spec.testId];
    // How the bug fails the test travels with the run (runner.ts reads it back): a different failure is not the expected one.
    const how = failures?.length ? `    test.info().annotations.push({ type: ${lit(KNOWN_BUG_FAILURE)}, description: ${lit(JSON.stringify(failures.slice(0, 10)))} });\n` : "";
    return `    test.fail(true, ${lit(`Tracks the open bug ${bug.slice(0, 300)}`)});\n${how}`;
}

export const playwrightGenerator: ScriptGenerator = {
    framework: "playwright",
    kind: "web",
    executable: true,
    render(spec: TestSpec, ctx: RenderContext): RenderedScript {
        // Generated data's tag is read when the script runs ({{runTag}} is RUN_TAG): a downloaded test makes a new record on every run.
        const stored = runTagOf(spec);
        if (stored) spec = { ...spec, steps: retagSteps(spec.steps, stored, "{{runTag}}"), testData: Object.fromEntries(Object.entries(spec.testData).map(([k, v]) => [k, k === RUN_TAG_KEY ? v : v.split(stored).join("{{runTag}}")])) };
        // Health asserts are "soft": a failing one is recorded (its step is reported as failed) but the next
        // one still runs, so one run lists every kind of problem a page has. The test fails at the end.
        const isHealth = (s: Step) => s.action === "assert" && isHealthCheck(s.check);
        const health = spec.steps.some(isHealth);
        // A health check through a journey, or after signing in, judges the page it ends on, not the way there (health/checks.ts healthOnlyPage).
        const onlyEnd = health && (spec.tags.includes(JOURNEY_END_TAG) || spec.tags.includes("signed-in")) ? spec.steps.findIndex(isHealth) : -1;
        // Stored sign-in details are only ever typed on the application's own site: refused here when a step goes elsewhere first, and checked
        // again in the script against the page's real address right before the value is used (a redirect cannot get around it).
        assertCredentialsStayHome(spec, ctx);
        // Requests inside a web test go only to the application or its API address, and are judged by the answer checks a web test runs.
        const requestProblems = webRequestProblems(spec, ctx);
        if (requestProblems.length) throw new Error(requestProblems.join(" "));
        const soft = softOutcomeChecks(spec.steps);
        // A wait for a response listens from the step before it (or from its own start when it is the first step), so the response is not missed.
        const listen = (i: number): string => {
            const at = isResponseWait(spec.steps[i + 1]) ? i + 1 : i === 0 && isResponseWait(spec.steps[0]) ? 0 : -1;
            if (at < 0) return "";
            const wait = spec.steps[at] as Extract<Step, { action: "wait" }>;
            // A wait that keeps the answer reads it through a route (KEPT_CALL_HELPER_SOURCE in ../web/checks.ts).
            if (wait.extract) return `responseWaits[${at}] = keepAnswer(page, ${expr(wait.value ?? "")});\n        `;
            return `responseWaits[${at}] = page.waitForResponse((r) => r.url().includes(${expr(wait.value ?? "")})).catch((e: Error) => e);\n        `;
        };
        const usesCredentials = specUsesCredentials(spec);
        const originCheck = (step: Step): string =>
            !usesCredentials || !stepUsesCredentials(step, spec.testData)
                ? ""
                : step.action === "navigate"
                  ? `assertOwnOrigin(new URL(${expr(step.url)}, BASE_URL).toString(), BASE_URL);\n        `
                  : "assertOwnOrigin(page.url(), BASE_URL);\n        ";
        // A step "in the popup" works in the window an earlier click opened: inside its body `page` is that window (popupPage() says so plainly when none is open).
        const inPopup = (step: Step): string => {
            if (!("inPopup" in step) || step.inPopup !== true) return "";
            if (step.action === "assert" && MAIN_PAGE_ONLY_CHECKS.has(step.check)) throw new Error(`The check "${step.check}" works on the page the test started on, not in a popup`);
            return "const page = popupPage();\n        ";
        };
        // Dialogs: the step after a dialog step checks the dialog appeared and said what it should.
        const dialogs = spec.steps.some((s) => s.action === "dialog");
        const dialogCheck = (i: number) => (i > 0 && spec.steps[i - 1]!.action === "dialog" ? "\n        await dialogShown(dialogPending, dialogExpected);\n        dialogPending = undefined;" : "");
        // Consent banners and the overlays the project's notes name are closed before each action (../web/interruptions.ts).
        const interruptions = `\n${overlayHelperSource(overlayRules(ctx.notes))}${dialogs ? `\n${DIALOG_HELPER_SOURCE}` : ""}${spec.steps.some((s) => s.action === "download") ? `\n${DOWNLOAD_HELPER_SOURCE}` : ""}`;
        const interruptionSetup = `    await installOverlayHandlers(page);\n${dialogs ? '    let dialogPending: Promise<string> | undefined;\n    let dialogExpected = "";\n' : ""}`;
        const steps = spec.steps
            .map((step, i) => {
                const title = `${i + 1}. ${describeStep(step)}`;
                const body = `async () => {\n        ${inPopup(step)}${originCheck(step)}${listen(i)}${renderStep(step, snapshotName(spec.testId, i), i, soft.has(i) ? title : undefined, nearbyTargets(spec.steps, i), !settledBefore(spec.steps, i))}${dialogCheck(i)}\n    }`;
                // The evidence recorder labels what happens from here on with this step's number.
                return isHealth(step)
                    ? `${i === onlyEnd ? `    healthOnlyPage(health, ${lit(checkedPath(spec.steps))});\n` : ""}    evidenceStep(page, ${i + 1});\n    await test.step(${lit(title)}, ${body}).catch((e) => healthFailures.push(e));`
                    : `    evidenceStep(page, ${i + 1});\n    await test.step(${lit(title)}, ${body});`;
            })
            .join("\n");
        // The collector listens from the very first moment, i.e. before the first navigation.
        const healthSetup = health ? `    const health = installHealthCollector(page, new URL(BASE_URL).origin);\n    const healthFailures: unknown[] = [];\n` : "";
        const healthEnd = `${health ? `\n    if (healthFailures.length) throw healthFailures[0];` : ""}${soft.size ? `\n    // The outcome checks above ran soft so each one reports; this hard check makes sure the test still fails when one did.\n    expect(test.info().errors.length, "Outcome checks failed (see the steps above)").toBe(0);` : ""}`;
        const responseSetup = spec.steps.some(isResponseWait) ? "    const responseWaits: Record<number, Promise<unknown>> = {};\n" : "";
        const remembers = spec.steps.some((s) => s.action === "remember" || (s.action === "assert" && s.check === "remembered"));
        // A kept response and a relation read the latest answer too, so their scripts carry the request helper (which declares it).
        const requests = spec.steps.some((s) => s.action === "request" || (s.action === "wait" && !!s.extract) || isRelation(s));
        // Popups and uploads add their pieces only to the scripts that use them, so every other script stays exactly as it was.
        const popupSetup = interruptionSetup + (usesPopups(spec) ? POPUP_SETUP : "");
        const uploads = spec.steps.some((s) => s.action === "upload");

        // Only scripts that audit accessibility depend on @axe-core/playwright.
        const a11y = spec.steps.some((s) => s.action === "assert" && s.check === "a11y");
        const a11yImports = a11y
            ? `import type { Locator, Page } from "@playwright/test";\nimport { AxeBuilder } from "@axe-core/playwright";\n`
            : "";
        const dataRows = dataRowsFor(spec, ctx);
        // Generated test data (testData.runTag): the records the page creates with it are written down for cleanup.
        const runTag = runTagOf(spec);
        const newer = newerPlaywrightNeeded(spec);
        const content = `${fileHeader(spec, "Playwright")}${newer ? `\n${needsPlaywrightLine(newer)}` : ""}
import { test, expect } from "@playwright/test";
${RUN_ADDRESS_IMPORT}${a11yImports}${needsTotp(spec) ? TOTP_IMPORT : ""}${uploads ? UPLOAD_IMPORTS : ""}${runTag ? CLEANUP_IMPORTS : ""}${riskyKindOf(spec) === "identity-write" ? RISKY_FS_IMPORT : ""}
${savedSignInLine(spec)}const BASE_URL = process.env.BASE_URL ?? ${lit(ctx.baseUrl)};
${dataRows ? dataSetDeclaration(spec, dataRows) : dataDeclaration(spec, true)}
${RUN_ADDRESS_HELPER_SOURCE}
${EVIDENCE_HELPER_SOURCE}
// Failure evidence: the page's network calls and console lines are kept in memory and attached to the result only when the test fails.
test.beforeEach(async ({ page }) => {
    installEvidence(page, BASE_URL);
});
test.afterEach(async ({ page }, testInfo) => {
    await evidenceAttach(page, testInfo);
});
${a11y ? `\n${a11yHelper(spec.tags.includes(A11Y_ALL_RULES_TAG), spec.tags.includes(A11Y_KEYBOARD_TAG))}` : ""}${usesCredentials ? `\n${CREDENTIAL_ORIGIN_HELPER_SOURCE}` : ""}${needsTotp(spec) ? `\n${TOTP_HELPER_SOURCE}` : ""}${signsInAsAccount(spec) ? `\nconst IGNORE_HTTPS_ERRORS = ${ignoresHttpsErrors(spec)};\n${ACCESS_HELPER_SOURCE}${spec.steps.some((s) => s.action === "continueAs") ? CONTINUE_AS_HELPER_SOURCE : ""}` : ""}${health ? `\n${HEALTH_HELPER_SOURCE}` : ""}${spec.steps.some((s) => s.action === "assert" && s.check === "pageSpeed") ? `\n${PERF_HELPER_SOURCE}` : ""}${spec.steps.some((s) => s.action === "assert" && s.check === "inputHandling") ? `\n${INPUT_HELPER_SOURCE}` : ""}${spec.steps.some((s) => s.action === "assert" && s.check === "looksRight") ? `\n${VISION_HELPER_SOURCE}` : ""}${a11y || spec.steps.some((s) => s.action === "assert" && s.check === "looksRight") ? `\n${SETTLE_HELPER_SOURCE}` : ""}${uploads ? `\n${UPLOAD_HELPER_SOURCE}` : ""}${remembers ? `\n${REMEMBER_HELPER_SOURCE}` : ""}${spec.steps.some((s) => s.action === "assert" && isItemTextCheck(s)) ? `\n${ITEM_TEXT_HELPER_SOURCE}` : ""}${requests ? `\n${webRequestHelperSource(lit(ctx.apiBaseUrl ?? ctx.baseUrl))}` : ""}${spec.steps.some((s) => s.action === "wait" && !!s.extract) ? `\n${KEPT_CALL_HELPER_SOURCE}` : ""}${spec.steps.some(isRelation) ? `\n${RELATION_HELPER_SOURCE}` : ""}${dbCheckSetup(spec.steps).helper}${interruptions}${usesLabelField(spec) ? `\n${LABEL_FIELD_HELPER_SOURCE}\n` : ""}${usesEmail(spec) ? `\n${EMAIL_HELPER_SOURCE}` : ""}${runTag ? `\n${CLEANUP_HELPER_SOURCE}${webCleanupScriptSource({ testId: spec.testId, tag: runTag, ops: mergeOperations(ctx.deleteOps, deleteOperationsOfSpec(spec)) })}` : ""}
${dataRows ? "for (const [rowIndex, row] of ROWS.entries()) {\n" : ""}test(${dataRows ? rowTitle(spec) : lit(`${spec.testId}: ${spec.title}`)}, ${testDetails(spec)}, async ({ page }) => {
${knownBugLine(spec, ctx)}${riskyGateLine(spec)}${sessionEndLine(spec)}${dataRows ? `    ${ROW_SETUP}\n` : ""}${spec.pinnedTime ? renderPinnedTime(spec.pinnedTime) : ""}${dbCheckSetup(spec.steps).start}${healthSetup}${responseSetup}${popupSetup}${steps}${healthEnd}
});
${dataRows ? "}\n" : ""}`;
        // The stored tag is "qa" and four letters or digits, distinct enough to replace everywhere it appears (values, checks, cleanup).
        // Text that stays as written (step titles, an ARIA template) shows the tag itself.
        const shown = runTag ? content.split("{{runTag}}").join(runTag) : content;
        return { framework: "playwright", filename: scriptFilename(spec), content: runTag && ctx.runTag && RUN_TAG.test(ctx.runTag) ? shown.split(runTag).join(ctx.runTag) : shown, language: "typescript" };
    },
};

/**
 * A check that starts from a test account's saved sign-in (SAVED_SIGN_IN_TAG) opens its browser with it: the run writes it to the file named
 * by TEST_<NAME>_STORAGE_STATE (auth/run-session.ts). No trace: it would hold the session's cookies. Without one the check starts signed out,
 * and its "Signed in as" step says so.
 */
function savedSignInLine(spec: TestSpec): string {
    const role = spec.tags.find((t) => t.startsWith(SAVED_SIGN_IN_TAG))?.slice(SAVED_SIGN_IN_TAG.length);
    if (!role || !/^[a-z][a-z0-9_-]{0,23}$/.test(role)) return "";
    return `// Starts signed in as the test account “${role}” with its saved sign-in, when the run has it.\ntest.use({ storageState: process.env.TEST_${role.toUpperCase().replace(/-/g, "_")}_STORAGE_STATE || undefined, trace: "off" });\n`;
}
