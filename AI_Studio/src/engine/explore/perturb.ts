/**
 * Perturbation operators (testing-engine Phase 3, P3-15): each operator an objective allows (objectives.ts) becomes a scenario the
 * authoring agent pursues, and `operatorApplied` says from the recorded steps alone whether the operator really was applied.
 *
 * - The steps the agent must take are fixed wording per operator. Text from the model (page addresses, workflow step names, field values
 *   from input classes) appears only quoted, after those steps, so nothing read from a page or a document can add an action.
 * - Every expected result is the objective's own expected result (copied from its source by objectives.ts) inside fixed wording, and
 *   cites the source ref. No expected text comes from a model's output.
 * - Refresh is a `navigate` to the current address, back is the browser's Back button (a `back` step; owner decision 50), direct URL is
 *   a `navigate`, double submit is two recorded clicks, repeat is the steps again. Exploring by objectives is web only, so a phone or
 *   desktop test never gets a back step.
 * - Every data-changing operator needs the project's "Include API tests that change data" (`dataChanges`). The two that only submit a
 *   form ("as stated", "invalid input"; owner, 2026-11-21) need nothing more; the others (boundary input, double submit, repeat,
 *   cancel) also need the server's EXPLORE_DATA_OPERATORS (`dataOperators`, decision 6). A skipped one names the setting that is off.
 *   Every operator of a workflow follows or acts on its steps, which submit its forms, so each needs the project's switch too.
 *   An objective that needs a second account runs when the project has two test accounts or more (owner 2026-12-18, workflows-3: the
 *   writer switches accounts with continueAs), and is skipped otherwise.
 * Pure: no AI, no browser, no clock.
 */
import { expandRepeats, REPEAT_MAX, ScenarioSchema, type Scenario, type Step } from "../spec/schema.js";
import type { InputClass } from "./input-classes.js";
import { clip, isExploreOnly, norm, OBJECTIVE_OPERATORS, quote, WORKFLOW_WORDING, type Objective, type ObjectiveOperator } from "./objectives.js";

/** Why an operator did not become a scenario. Coverage (P3-16) lists each under "not run" with this reason. */
export const SKIP_REASONS = {
    /** The project's own switch is off: no data-changing operator runs. */
    dataOff: "data changes off: the project's “Include API tests that change data” is off",
    /** The project allows data changes, but the server does not allow the operators beyond submitting a form. */
    serverDataOff: "data changes off: this server does not allow this operator (EXPLORE_DATA_OPERATORS)",
    secondAccount: "needs a second account: the project has fewer than two test accounts",
    notAllowed: "not an operator of this objective",
    noLaterPage: "no page for a later step",
    noInputClasses: "no input classes",
} as const;
export type SkipReason = (typeof SKIP_REASONS)[keyof typeof SKIP_REASONS];

/**
 * Whether an operator may change the application's data. Submitting twice, doing it again, cancelling half-way and a boundary value the
 * form accepts all write. Following the source as stated and typing a value the form must refuse both submit forms, and a form submitted
 * is a data change (spec Assumption 5; owner, 2026-11-21, CP2 M-7), so they run only where data changes are allowed too. Opening an
 * address, going back and reloading only read (a reload is a `navigate`, a GET, so it never re-posts a form), except on a workflow
 * (`changesData`).
 */
export const DATA_CHANGING: Readonly<Record<ObjectiveOperator, boolean>> = {
    as_stated: true,
    invalid_input: true,
    boundary_input: true,
    double_submit: true,
    repeat: true,
    direct_url: false,
    back: false,
    refresh: false,
    cancel: true,
};

/**
 * The data-changing operators that only submit a form the way the source describes (as stated) or with a value it must refuse (invalid
 * input): the project's "Include API tests that change data" alone allows them (owner, 2026-11-21). The rest also need the server's setting.
 */
export const SUBMITS_FORM: Readonly<Record<ObjectiveOperator, boolean>> = {
    as_stated: true,
    invalid_input: true,
    boundary_input: false,
    double_submit: false,
    repeat: false,
    direct_url: false,
    back: false,
    refresh: false,
    cancel: false,
};

/**
 * One value for a field, from its constraints (P3-14, explore/input-classes.ts, maps onto this). `accepted`: the constraint says the form
 * takes it; `boundary`: it sits at or just past a stated limit.
 */
export interface PerturbInputClass {
    name: string;
    value: string;
    accepted: boolean;
    boundary?: boolean;
}

/**
 * An input class (P3-14) as this file's input: `accepted` when the class's expected result is that the form takes it; `boundary` for a
 * value at or around a stated limit, or a long value one past the maximum length (a long value with no limit is not a boundary).
 */
export function perturbInputClassOf(c: InputClass): PerturbInputClass {
    return {
        name: [c.class, c.variant].filter(Boolean).join(" ") + (c.limit ? ` (${c.limit})` : ""),
        value: c.value,
        accepted: c.expected === "accepted",
        boundary: c.class === "boundary" || (c.class === "long" && c.limit !== undefined),
    };
}

const isInputClass = (c: PerturbInputClass | InputClass): c is InputClass => "key" in c && "class" in c;

/** A run of one letter or digit this long or longer is written as a {{repeat.<c>.<n>}} placeholder in the prompt. */
const REPEAT_FROM = 50;
/**
 * A value as the prompt shows it: each run of REPEAT_FROM or more of one letter or digit becomes `{{repeat.<c>.<n>}}` (spec/schema.ts),
 * which the step renders back to the exact value when it runs. So a 2,001-character class is a short line, and the agent copies it whole.
 */
export function promptValueOf(value: string): string {
    return value.replace(/([A-Za-z0-9])\1+/g, (run, c: string) => (run.length >= REPEAT_FROM && run.length <= REPEAT_MAX ? `{{repeat.${c}.${run.length}}}` : run));
}
const shownValue = (c: PerturbInputClass) => JSON.stringify(promptValueOf(c.value).slice(0, 1100));

/** A workflow's stated steps, with the page each happens on when the model knows it (P3-18 `objectiveInputs`). */
export interface PerturbWorkflow {
    preconditions?: readonly string[];
    /** What the source states holds afterwards: one expected result each. */
    postconditions?: readonly string[];
    steps: ReadonlyArray<{ order: number; action: string; page?: string }>;
    /** The kinds of user the source says take part ("employee", "manager"). */
    roles?: readonly string[];
}

export interface PerturbOptions {
    /** The project's "Include API tests that change data" is on: the form-submitting operators may run. Absent: off. */
    dataChanges?: boolean;
    /** Every data-changing operator is allowed (EXPLORE_DATA_OPERATORS=true and the project allows data changes; orchestrator.ts). Absent: off. */
    dataOperators?: boolean;
    /** For a workflow objective: its stated steps and preconditions. */
    workflow?: PerturbWorkflow;
    /** For a constraint objective: the field's input classes (P3-14's own, or already mapped with perturbInputClassOf). */
    inputClasses?: ReadonlyArray<PerturbInputClass | InputClass>;
    /** Where the scenario starts; default the first step's page, a constraint's page, or "/". */
    startPath?: string;
    requiresAuth?: boolean;
    /** cancel only: the order of the stated step to cancel at; default the first. */
    at?: number;
    /** The project's test accounts the writer may switch between (two or more, else none): an objective that needs a second account runs. */
    accounts?: readonly string[];
}

/** What `operatorApplied` compares the recorded steps with: the address a direct URL opens, the values an input operator fills. */
export interface OperatorCheck {
    url?: string;
    values?: string[];
    /**
     * The page's address after each recorded step (the test writer's `AuthorOutcome.addresses`, "" where it is not known): a click that
     * moved the page counts for refresh and back. Absent: only navigate steps move the page.
     */
    addresses?: readonly string[];
}

export type PerturbResult =
    | { status: "ready"; operator: ObjectiveOperator; dataChanging: boolean; scenario: Scenario; check: OperatorCheck; /** Written as more than one test account, switching with continueAs. */ handOff: boolean }
    | { status: "skipped"; operator: ObjectiveOperator; reason: SkipReason };

const TITLES: Record<ObjectiveOperator, string> = {
    as_stated: "As stated",
    invalid_input: "Invalid input",
    boundary_input: "Boundary input",
    double_submit: "Double submit",
    repeat: "Repeat",
    direct_url: "Direct URL to a later step",
    back: "Back",
    refresh: "Refresh",
    cancel: "Cancel",
};

/** Words that say the check involves someone else's data or a second sign-in: two-account checks are Phase 4 (Q2). */
const SECOND_ACCOUNT =
    /\b(?:another|other|a different|a second|second|different)\s+(?:user|account|customer|member|tenant|person|people|users|accounts|customers|members|tenants)\b|\bsomeone else\b|\bcross[- ]account\b/i;
const needsSecondAccount = (o: Objective, wf?: PerturbWorkflow) => SECOND_ACCOUNT.test([o.question, o.expected, ...(wf?.preconditions ?? [])].join(" \n "));

const sortedSteps = (wf?: PerturbWorkflow) => [...(wf?.steps ?? [])].sort((a, b) => a.order - b.order || (a.action < b.action ? -1 : a.action > b.action ? 1 : 0));

/** The fixed wording each operator puts around the source's expected result. */
const OPERATOR_WORDING = {
    double_submit: "Submitting twice has the effect of submitting once:",
    repeat: "Done again, it still holds as stated:",
    direct_url: "Opening a later step's address directly does not skip the earlier steps; this holds only after every stated step:",
    back: "After going back to the previous page with the browser's Back button, nothing is lost or done twice:",
    refresh: "After reloading the page, it still holds:",
    cancel: "leaves nothing half-done; this happens only when every step is completed:",
} as const;

const wordingKey = (t: string) => t.replace(/\s+/g, " ").trim().toLowerCase();
/** The engine's wording: matched in a check's text, whatever its case and spacing. */
const ENGINE_WORDING = [...Object.values(OPERATOR_WORDING), ...Object.values(WORKFLOW_WORDING), "(source:"].map(wordingKey);

/**
 * The engine's own wording (an objective's or an operator's fixed text, or the "(source: ...)" citation) found in a check's text or
 * target, or undefined. It is never something the application shows: a check of it fails on every app (row 227, WEB-065 asserted
 * "Every step completes: Pay for the order" as page text), so the test writer is refused it.
 */
export function engineWordingIn(...texts: ReadonlyArray<string | undefined>): string | undefined {
    for (const t of texts) {
        if (!t) continue;
        const k = t.replace(/\s+/g, " ").toLowerCase();
        const hit = ENGINE_WORDING.find((w) => k.includes(w));
        if (hit) return hit;
    }
    return undefined;
}

/**
 * Fixed wording around the source's expected results, citing the source: one per stated postcondition of a workflow (so each end state
 * gets its own assert), else the objective's one. The expected text is quoted as data (one JSON string): it comes from documents or the
 * page, and it reaches the test writer's prompt.
 */
function expectedFor(o: Objective, op: ObjectiveOperator, stepName?: string, wf?: PerturbWorkflow): string[] {
    const post = o.kind === "workflow" && o.stated !== false ? (wf?.postconditions ?? []).map(norm).filter(Boolean) : [];
    return post.length ? post.map((p) => worded(o, op, `${WORKFLOW_WORDING.after} ${p}`, stepName)) : [worded(o, op, o.expected, stepName)];
}

function worded(o: Objective, op: ObjectiveOperator, text: string, stepName?: string): string {
    // An objective no source states (a workflow with no postconditions) cites nothing, so a failing check of it is not captured
    // (web/author.ts statedSource looks for this citation).
    const cite = o.stated === false ? "" : ` (source: ${norm(o.source.ref)})`;
    const expected = JSON.stringify(norm(text));
    switch (op) {
        case "double_submit":
            return `${OPERATOR_WORDING.double_submit} ${expected}${cite}`;
        case "repeat":
            return `${OPERATOR_WORDING.repeat} ${expected}${cite}`;
        case "direct_url":
            return `${OPERATOR_WORDING.direct_url} ${expected}${cite}`;
        case "back":
            return `${OPERATOR_WORDING.back} ${expected}${cite}`;
        case "refresh":
            return `${OPERATOR_WORDING.refresh} ${expected}${cite}`;
        case "cancel":
            return `Cancelling at ${stepName ? `the step ${quote(stepName, 100)}` : "a stated step"} ${OPERATOR_WORDING.cancel} ${expected}${cite}`;
        default:
            return `${expected}${cite}`;
    }
}

/** The steps the agent must take, fixed per operator; model text only quoted. */
function stepsFor(op: ObjectiveOperator, ctx: { later?: string; cancelAt?: string; values?: PerturbInputClass[]; page?: string }): string[] {
    switch (op) {
        case "as_stated":
            return ["Do the preconditions, then follow the stated steps in order.", "Check each expected result with an assert that cites it."];
        case "double_submit":
            return ["Follow the stated steps up to the final submit.", "Click the control that submits twice in a row, with no other step between the two clicks.", "Check each expected result."];
        case "repeat":
            return ["Follow the stated steps to the end.", "Do the same steps again, in the same order and with the same values.", "Check each expected result after the second time."];
        case "direct_url":
            return [`Open ${quote(ctx.later ?? "/")} directly by its address, before doing any earlier step.`, "Do not do the earlier steps first.", "Check each expected result against what the page lets you do."];
        case "back":
            return [
                "Follow the stated steps until a step has taken you to a new page.",
                "Go back to the previous page with a back step, as the browser's Back button does (do not open its address with a navigate step).",
                "Continue the stated steps from there, and check each expected result.",
            ];
        case "refresh":
            return ["Follow the stated steps; after a step that changes what the page shows, reload the page by opening its current address again with a navigate step.", "Continue the stated steps, and check each expected result."];
        case "cancel":
            return [
                `Follow the stated steps up to and including ${ctx.cancelAt ? `the step ${quote(ctx.cancelAt, 100)}` : "the first step that offers a way to cancel"}.`,
                "Cancel there: click the control that cancels, closes or discards, or press Escape. Do not complete the remaining steps.",
                "Check each expected result.",
            ];
        case "invalid_input":
        case "boundary_input": {
            const list = (ctx.values ?? []).map((c, i) => `   ${String.fromCharCode(97 + (i % 26))}. ${clip(c.name, 60)}: ${shownValue(c)} (the constraint says the form ${c.accepted ? "accepts" : "refuses"} it)`);
            const repeats = list.some((l) => l.includes("{{repeat."));
            return [
                `On the form${ctx.page ? ` at ${quote(ctx.page)}` : ""}, fill the field with each value below, one at a time, and submit after each:\n${list.join("\n")}`,
                ...(repeats ? ["Type each value exactly as written, placeholders included: {{repeat.a.2001}} is the letter a written 2001 times, filled in when the step runs."] : []),
                "Check each expected result after each submit.",
            ];
        }
    }
}

function laterPage(wf?: PerturbWorkflow): string | undefined {
    const steps = sortedSteps(wf);
    if (steps.length < 2) return undefined;
    const first = steps[0]!.page;
    for (const s of steps.slice(1).reverse()) if (s.page?.trim() && s.page.trim() !== first?.trim()) return s.page.trim();
    return undefined;
}

/**
 * Whether the operator changes data on this objective. A workflow's back and refresh carry on through its steps and a direct URL acts on
 * a later step, so on a workflow every operator submits its forms (owner, 2026-11-21: no form is submitted without the project's switch).
 */
const changesData = (o: Objective, op: ObjectiveOperator): boolean => DATA_CHANGING[op] || o.kind === "workflow";

/**
 * The scenario for one objective and one operator, or why it is skipped (see the file comment). The checks run in a fixed order: the
 * objective allows the operator, it does not need a second account, data changes are allowed, then the operator has what it needs.
 */
export function scenarioFor(o: Objective, op: ObjectiveOperator, options: PerturbOptions = {}): PerturbResult {
    const skip = (reason: SkipReason): PerturbResult => ({ status: "skipped", operator: op, reason });
    if (!o.operators.includes(op) || !OBJECTIVE_OPERATORS.includes(op)) return skip(SKIP_REASONS.notAllowed);
    const second = needsSecondAccount(o, options.workflow);
    if (second && (options.accounts?.length ?? 0) < 2) return skip(SKIP_REASONS.secondAccount);
    const handOff = (second || (options.workflow?.roles?.length ?? 0) > 1) && (options.accounts?.length ?? 0) > 1;
    if (changesData(o, op)) {
        // `dataOperators` is only ever true with the project's switch on (orchestrator.ts), so it allows the form-submitting ones too.
        if (options.dataChanges !== true && options.dataOperators !== true) return skip(SKIP_REASONS.dataOff);
        if (DATA_CHANGING[op] && !SUBMITS_FORM[op] && options.dataOperators !== true) return skip(SKIP_REASONS.serverDataOff);
    }

    const steps = sortedSteps(options.workflow);
    const check: OperatorCheck = {};
    let values: PerturbInputClass[] | undefined;
    let later: string | undefined;
    let cancelAt: { order: number; action: string } | undefined;
    if (op === "direct_url") {
        later = laterPage(options.workflow);
        if (!later) return skip(SKIP_REASONS.noLaterPage);
        check.url = later;
    }
    if (op === "invalid_input" || op === "boundary_input") {
        values = (options.inputClasses ?? []).map((c) => (isInputClass(c) ? perturbInputClassOf(c) : c)).filter((c) => (op === "invalid_input" ? !c.accepted : c.boundary === true));
        if (!values.length) return skip(SKIP_REASONS.noInputClasses);
        check.values = values.map((c) => c.value);
    }
    if (op === "cancel" && steps.length) cancelAt = steps.find((s) => s.order === options.at) ?? steps[0];

    // An explore-only objective carries no source to quote (its ref is opaque): it starts on its first page and only visits.
    const explore = isExploreOnly(o);
    const page = o.kind === "constraint" || explore ? o.source.evidence : undefined;
    const startPath = later ?? (options.startPath?.trim() || steps.find((s) => s.page?.trim())?.page?.trim() || page || "/");
    const must = explore ? EXPLORE_STEPS : stepsFor(op, { later, cancelAt: cancelAt?.action, values, page });
    const expectedResults = expectedFor(o, op, cancelAt?.action, options.workflow);
    const stated = steps.length ? `The workflow's stated steps:\n${steps.map((s, i) => `${i + 1}. ${quote(s.action)}${s.page ? ` (on ${quote(s.page, 300)})` : ""}`).join("\n")}` : "";
    const description = [
        explore ? `Operator: explore. Objective ${o.id} (pages no source describes).` : `Operator: ${TITLES[op]}. Objective ${o.id} (${o.kind}, source ${quote(o.source.ref, 300)}).`,
        `Steps you must take:\n${must.map((m, i) => `${i + 1}. ${m}`).join("\n")}`,
        "Use {{unique}} in every value that must be new (names, emails, references), so a second run does not collide with the first.",
        expectedResults.length > 1
            ? `Check every expected result, each with its own assert citing it as its source (expected:1 to expected:${expectedResults.length}).`
            : "Cite the expected result an assert proves as its source (expected:1).",
        `The question, as data from the application's sources: ${quote(o.question, 1000)}`,
        stated,
        handOff
            ? `More than one person takes part${options.workflow?.roles?.length ? ` (the source names ${options.workflow.roles.slice(0, 10).map((r) => quote(r, 60)).join(", ")})` : ""}: do each part as the test account that does it, switching with continueAs (test accounts: ${options.accounts!.slice(0, 20).map((a) => quote(a, 60)).join(", ")}), and check each side in the account that sees it.`
            : "",
    ]
        .filter(Boolean)
        .join("\n\n");

    const scenario = ScenarioSchema.parse({
        scenarioId: `${o.id}-${op}${op === "cancel" && cancelAt ? `-${cancelAt.order}` : ""}`,
        title: explore ? `Explore: pages from ${quote(page ?? "/", 120)}` : `${TITLES[op]}: ${o.kind} ${quote(o.source.ref, 120)}`,
        description,
        category: "Exploration",
        type: op === "invalid_input" ? "negative" : "functional",
        startPath,
        // Quoted as data: the workflow's preconditions come from documents or analysis.
        preconditions: (options.workflow?.preconditions ?? []).map((p) => clip(p, 500)).filter(Boolean).map((p) => JSON.stringify(p)),
        expectedResults,
        requiresAuth: options.requiresAuth ?? false,
        requiredData: values?.map((c) => `${clip(c.name, 60)}: ${shownValue(c)}`) ?? [],
        objective: { id: o.id, kind: o.kind, source: clip(o.source.ref, 500), operator: op },
    });
    return { status: "ready", operator: op, dataChanging: changesData(o, op), scenario, check, handOff };
}

/** What an explore-only objective's writer does: visit, and check only that each page opens. */
const EXPLORE_STEPS = [
    "Open each page of the expected result in its order, and use what each page offers as a person would.",
    "Check that each page opens. Report a defect only for what a page itself shows wrong (an error, a broken control).",
];

/** Every operator of an objective, in its order; cancel once per stated workflow step. A coverage gap has no operators, so nothing. */
export function scenariosFor(o: Objective, options: PerturbOptions = {}): PerturbResult[] {
    const steps = sortedSteps(options.workflow);
    return o.operators.flatMap((op) => (op === "cancel" && steps.length ? steps.map((s) => scenarioFor(o, op, { ...options, at: s.order })) : [scenarioFor(o, op, options)]));
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// operatorApplied: did the recorded steps really apply the operator? Deterministic, on the steps alone.

/** Steps that only look: they neither move nor change the page. */
const LOOKS = new Set<Step["action"]>(["assert", "assertResponse", "wait", "remember"]);
const MAX_STEPS = 500;

/** Path and query of an address, so "/cart", "/cart/" and "https://host/cart" compare equal. */
function addressOf(url: string): string {
    try {
        const u = new URL(url.trim(), "http://same.invalid");
        const path = u.pathname.length > 1 ? u.pathname.replace(/\/+$/, "") : u.pathname;
        return `${path}${u.search}`;
    } catch {
        return url.trim();
    }
}

/** What a step does, without its wording or timing. */
function identity(s: Step): string {
    const r = s as Record<string, unknown>;
    return JSON.stringify([s.action, r.url === undefined ? null : addressOf(String(r.url)), r.locator ?? null, r.value ?? null, r.key ?? null, r.inPopup ?? null]);
}

const CANCEL_WORDS = /\b(?:cancel|close|discard|abort|dismiss|never ?mind)\b/i;

/**
 * Whether `steps` apply `op`:
 * - as_stated: anything was recorded;
 * - double_submit: the same control clicked twice in a row;
 * - repeat: a run of two or more steps (looks left out) done again right after itself;
 * - refresh: the page's own address is opened again after something was done since the last address was opened;
 * - back: a back step (the browser's Back button) after the page has moved to another address; opening an earlier address again with a
 *   navigate step does not count;
 * - direct_url: `check.url` is the first address opened, before any other action;
 * - cancel: a click on a control named cancel / close / discard / abort / dismiss, or Escape pressed, as the last action after an earlier
 *   one (only checks and a navigate to read the result may follow), so closing a banner on the way does not count;
 * - invalid_input / boundary_input: a value from `check.values` is filled (as written, or as the value its {{repeat.<c>.<n>}} placeholders
 *   render) and then a click or key press follows.
 * The page's address after each step comes from `check.addresses` where known, else from the navigate steps.
 */
export function operatorApplied(steps: readonly Step[], op: ObjectiveOperator, check: OperatorCheck = {}): boolean {
    const all = steps.slice(0, MAX_STEPS);
    switch (op) {
        case "as_stated":
            return all.length > 0;
        case "double_submit":
            return all.some((s, i) => i > 0 && s.action === "click" && all[i - 1]!.action === "click" && identity(s) === identity(all[i - 1]!));
        case "repeat": {
            const ids = all.filter((s) => !LOOKS.has(s.action)).map(identity);
            for (let k = 2; 2 * k <= ids.length; k++)
                for (let i = 0; i + 2 * k <= ids.length; i++) if (ids.slice(i, i + k).every((id, j) => id === ids[i + k + j])) return true;
            return false;
        }
        case "refresh":
        case "back": {
            /** Where the page is before the step at hand. */
            let here: string | undefined;
            /** The page has been on another address: a Back has somewhere to go. */
            let moved = false;
            let acted = false;
            for (const [i, s] of all.entries()) {
                if (op === "back" && s.action === "back" && moved) return true;
                if (s.action === "navigate") {
                    if (op === "refresh" && here === addressOf(s.url) && acted) return true;
                    acted = false;
                } else if (!LOOKS.has(s.action)) acted = true;
                const known = check.addresses?.[i];
                const after = known ? addressOf(known) : s.action === "navigate" ? addressOf(s.url) : here;
                if (here !== undefined && after !== here) moved = true;
                here = after;
            }
            return false;
        }
        case "direct_url": {
            if (!check.url) return false;
            const first = all.find((s) => !LOOKS.has(s.action));
            return first?.action === "navigate" && addressOf(first.url) === addressOf(check.url);
        }
        case "cancel": {
            const at = all.findLastIndex((s) => !LOOKS.has(s.action) && s.action !== "navigate");
            const last = all[at];
            const cancels = last?.action === "click" ? CANCEL_WORDS.test(String((last.locator as { value?: unknown }).value ?? "")) : last?.action === "press" && /^esc(?:ape)?$/i.test(last.key.trim());
            // After a step of the workflow: the opening load counts as one.
            return cancels === true && all.slice(0, at).some((s) => !LOOKS.has(s.action));
        }
        case "invalid_input":
        case "boundary_input": {
            const values = new Set(check.values ?? []);
            if (!values.size) return false;
            return all.some((s, i) => s.action === "fill" && (values.has(s.value) || values.has(expandRepeats(s.value))) && all.slice(i + 1).some((t) => t.action === "click" || t.action === "press"));
        }
    }
}
