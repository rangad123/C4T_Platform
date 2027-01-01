/**
 * Deterministic accessibility specs (no LLM): one "accessibility" spec per important discovered
 * page = open the page + `assert check:"a11y"` (axe-core, WCAG 2.0/2.1 A + AA, fails at "serious"
 * impact or above). Also classifies a failed a11y run as an application finding.
 */
import { runTagOf } from "../cleanup/helper.js";
import { routePath } from "../discovery/network.js";
import { sameSiteLanding } from "../discovery/start-url.js";
import { makeRunTag } from "../testdata/generate.js";
import type { DraftSpec } from "../api/test-specs.js";
import type { RenderContext } from "../generators/types.js";
import type { Step, TestSpec } from "../spec/schema.js";
import type { AppModel, PageModel, PageType } from "../understanding/app-model.js";
import type { ScriptRun } from "../validation/runner.js";
import { ownMessage } from "../check-finding.js";
import { PAGE_END } from "../web/checks.js";
import { SAVED_SIGN_IN_TAG, savedSignInTags, signedInPageSteps, signedInPreconditions, signedInTitle, type SignedInPlan } from "../identity/signed-in.js";
import { A11Y_ALL_RULES_PREFIX, A11Y_ALL_RULES_TAG, A11Y_FAILURE_PREFIX, A11Y_NEEDS_REVIEW_PREFIX, WCAG_TAGS, type A11yImpact } from "./audit.js";
import { A11Y_KEYBOARD_TAG } from "./keyboard.js";

/**
 * The rule version an audit runs (axe-core release and the WCAG tags), stamped on every generated spec's tags so results of different
 * rule versions are never compared as one. Written out, not read from axe-core: the runner program loads axe-core only when it audits.
 * Short enough to be a test-as-text tag (DSL_LIMITS.tag). tests/engine/checks/a11y-ruleset-unit.test.ts fails when the installed axe-core is another version.
 */
export const A11Y_RULESET = `axe-core@4.13.0 wcag ${WCAG_TAGS.map((t) => t.replace(/^wcag/, "")).join(",")}`;

export interface A11yGenOptions {
    maxPages: number;
    /** Times the usual per-type limit (engine/levels perTypeScale); default 1, Infinity: no per-type limit. */
    perTypeScale?: number;
    /** Minimum failing impact; defaults to "serious". */
    threshold?: A11yImpact;
    /** Keep every rule found, at every impact (an Accessibility agent's run): audit.ts A11Y_ALL_RULES_TAG. */
    allRules?: boolean;
    /** Pages only a signed-in account can open (identity/signed-in.ts): they get signed-in audits instead. */
    excludePaths?: ReadonlySet<string>;
    /** The run signs in (it has a signed-in plan): a page a visitor cannot reach is not asked to get sign-in details (SIGNS_IN_TAG). */
    signsIn?: boolean;
}

/** On a visitor's audit in a run that signs in: notReachedReason does not ask for the sign-in details the project already has. */
export const SIGNS_IN_TAG = "run-signs-in";

/** Lower = audited first. Types not listed here are skipped. */
const RANK: Partial<Record<PageType, number>> = {
    home: 0,
    login: 1,
    register: 2,
    checkout: 3,
    cart: 4,
    form: 5,
    search: 6,
    listing: 7,
    detail: 8,
    account: 9,
    dashboard: 10,
    content: 11,
    other: 12,
};

const PRIORITY: Partial<Record<PageType, TestSpec["priority"]>> = {
    home: "high",
    login: "high",
    register: "high",
    checkout: "high",
    cart: "medium",
    form: "medium",
    search: "medium",
    listing: "medium",
    detail: "medium",
    account: "medium",
    dashboard: "medium",
    content: "low",
    other: "low",
};

/** How many pages of one type are worth auditing (templated pages share their markup). */
const PER_TYPE: Partial<Record<PageType, number>> = { form: 3, listing: 2, content: 2 };

const LABEL: Partial<Record<PageType, string>> = {
    home: "Home",
    login: "Login",
    register: "Registration",
    checkout: "Checkout",
    cart: "Cart",
    form: "Form",
    search: "Search",
    listing: "Listing",
    detail: "Detail",
    account: "Account",
    dashboard: "Dashboard",
    content: "Content",
    other: "",
};

const NON_HTML = /\.(json|xml|txt|pdf|csv|zip|png|jpe?g|gif|svg|webp|ico|css|js|map|ya?ml)$/i;

/** Effective type: the crawler/analyzer's type, upgraded by what the page's forms are for. */
function effectiveType(p: PageModel): PageType {
    const purposes = new Set(p.forms.map((f) => f.purpose));
    if (p.path === "/" || p.path === "") return "home";
    if (p.type === "other" || p.type === "content") {
        if (purposes.has("login")) return "login";
        if (purposes.has("signup")) return "register";
        if (purposes.has("checkout")) return "checkout";
        if ([...purposes].some((x) => x === "contact" || x === "other")) return "form";
    }
    return p.type;
}

/**
 * Path template: ids, uuids, hashes and long numbers collapse so /product/1 and /product/2 dedupe. A hash route is part of the page (the
 * crawl keeps /#/basket as a page of its own, discovery/network.ts routeHash), so /#/basket and /#/orders are not both "/"; so is the
 * routing value of an app routed by query (routePath), so index.php?route=checkout/cart and ?route=product/category are not both
 * "/index.php", while ?route=product/product&product_id=40 and =41 are one page.
 */
function pattern(path: string): string {
    const routed = routePath(path);
    const [pathname] = routed.split(/[?#]/);
    const query = /\?[^#]*/.exec(routed)?.[0];
    const template = (p: string) =>
        p
            .split("/")
            .map((seg) =>
                /^\d+$/.test(seg) || /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(seg) || /^[0-9a-f]{16,}$/i.test(seg) || /\d{3,}/.test(seg) ? "{id}" : seg,
            )
            .join("/")
            .replace(/\/+$/, "");
    const route = /#!?\/[^?]*/.exec(routed)?.[0];
    return (template(pathname ?? "/") || "/") + (query ? template(query) : "") + (route ? template(route) : "");
}

/** On the application's origin, or where the site moved it on the same host (http to https, "www.": discovery/start-url.ts). */
function sameOrigin(p: PageModel, origin: string): boolean {
    try {
        return new URL(p.url).origin === origin || sameSiteLanding(origin, p.url) !== undefined;
    } catch {
        return true;
    }
}

export interface KeyPage {
    page: PageModel;
    type: PageType;
    /** Short page-kind label ("Home", "Login"...) when known. */
    label?: string;
    priority: TestSpec["priority"];
}

/**
 * The important, distinct, anonymously reachable pages of an application, most important first.
 * Shared by the deterministic per-page generators (accessibility audits, visual baselines).
 */
export function selectKeyPages(model: AppModel, maxPages: number, perTypeScale = 1): KeyPage[] {
    return pickPages(model, maxPages, perTypeScale).map(({ page, type }) => ({ page, type, label: LABEL[type], priority: PRIORITY[type] ?? "low" }));
}

export function generateA11ySpecs(model: AppModel, opts: A11yGenOptions): DraftSpec[] {
    const threshold = opts.threshold ?? "serious";
    const skip = opts.excludePaths ?? new Set<string>();
    return pickPages(model, opts.maxPages + skip.size, opts.perTypeScale ?? 1)
        .filter(({ page }) => !skip.has(page.path || "/"))
        .slice(0, opts.maxPages)
        .map(({ page, type }) => a11ySpec(page, type, threshold, opts.allRules === true))
        .map((d) => (opts.signsIn ? { ...d, tags: [...d.tags, SIGNS_IN_TAG] } : d));
}

/** First words of the step that proves the page opened as itself; notReachedReason keys on it. */
export const STAYED_PREFIX = "Still on ";

// shortcut: a fixed pause, not "until the network is quiet" (no such wait step yet); an app slower than this to ask for its session still slips through.
const STAYED_PAUSE_MS = 1_000;

/**
 * After opening a page: the address still names it. A page behind a sign-in sends a visitor to the sign-in page, and a check run there
 * would report the sign-in page under this page's name (MM-LIVE a11yB/uxB: /cart and /orders "clean"). None for "/": every address has it.
 * The path is matched from its start and only "/", "?…" or "#…" may follow it (web/checks.ts PAGE_END), so /login?redirect=/cart is not
 * /cart and /admin/login/?next=/admin/ is not /admin, after a pause for an app that asks for the session once loaded and only then moves
 * to its sign-in page. A hash route is the page on a hash-routed app (/#/basket), so it is kept: /#/basket sent to /#/login has left it.
 * A query before the hash is kept with it (/index.html?lang=en#/basket), as the address still has it there.
 */
export function stayedStep(path: string): Step[] {
    const route = hashRoute(path);
    const pathname = route ? `${path.split("#")[0] || "/"}${route}` : barePath(path);
    if (pathname === "/") return [];
    return [
        { action: "wait", ms: STAYED_PAUSE_MS, description: "Let the page finish loading: a page behind a sign-in may still move to the sign-in page" },
        { action: "assert", check: "urlPattern", expected: `${pathname}${PAGE_END}`, description: `${STAYED_PREFIX}${pathname}: the page was not left for a sign-in page` },
    ];
}

/** The page a "still on" pattern names: without its end (PAGE_END, or the `**` of steps written before it). */
const pageOf = (pattern: string) => (pattern.endsWith(PAGE_END) ? pattern.slice(0, -PAGE_END.length) : pattern.replace(/\*+$/, ""));

/** The page a check looked at: the one its last "Still on" step names (a check through a journey), else the last page it opened. */
export function checkedPath(steps: readonly Step[]): string {
    for (let i = steps.length - 1; i >= 0; i--) {
        const s = steps[i]!;
        if (s.action === "assert" && (s.check === "url" || s.check === "urlPattern") && s.description?.startsWith(STAYED_PREFIX)) return pageOf(String(s.expected));
        if (s.action === "navigate") return s.url || "/";
    }
    return "/";
}

/** On a check of the page a validated journey ends on, opened through the journey's own steps (it cannot be opened by its address). */
export const JOURNEY_END_TAG = "journey-end";
/** Pages checked through a journey at most per run: each check replays its journey. */
export const MAX_JOURNEY_END_PAGES = 5;
/** Steps after which the browser may be on another page. */
const MOVES: ReadonlySet<Step["action"]> = new Set(["click", "press", "select", "check", "dialog", "drag", "upload", "useBlock"]);
/** A path without its query, fragment and trailing slash: how pages are compared. */
export const barePath = (p: string) => (p.split(/[?#]/)[0] ?? "/").replace(/\/+$/, "") || "/";
/** The hash route of an address ("#/basket" of /#/basket?x=1, "#!/a" of /#!/a/), without its query and trailing slash; "" for none or a plain anchor. */
export const hashRoute = (p: string) => {
    const route = (/#!?\/[^?]*/.exec(p)?.[0] ?? "").replace(/\/+$/, "");
    return /^#!?$/.test(route) ? "" : route;
};
/** Where a browser is, as a page: its path, with its hash route when it has one. */
const landedPage = (url: string) => {
    const u = new URL(url);
    return u.pathname + hashRoute(u.hash);
};

/**
 * The page a journey ends on, as its own steps say it: the last page it opens or whose address it checks, with nothing after that which
 * could move the browser on. Undefined when the steps do not say (a click after the last address), or the journey works in a popup.
 */
export function journeyEndPath(journey: TestSpec, origin: string): string | undefined {
    const own = (u: string): string | undefined => {
        if (u.includes("{{")) return undefined;
        if (u.startsWith("/")) return barePath(u);
        try {
            const x = new URL(u);
            return x.origin === new URL(origin).origin ? barePath(x.pathname) : undefined;
        } catch {
            return undefined;
        }
    };
    let end: string | undefined;
    for (const s of journey.steps) {
        // A hand-over between people would submit and approve again for a check of one page.
        if (("inPopup" in s && s.inPopup) || s.action === "continueAs") return undefined;
        if (s.action === "navigate") end = own(s.url);
        else if (s.action === "assert" && s.check === "url" && typeof s.expected === "string") end = own(s.expected);
        // A glob: the fixed part before its end (PAGE_END, ** or *); one with a wildcard inside names no single page.
        else if (s.action === "assert" && s.check === "urlPattern" && typeof s.expected === "string") end = /^[^*?[\]{}]+$/.test(pageOf(s.expected)) ? own(pageOf(s.expected)) : undefined;
        else if (MOVES.has(s.action)) end = undefined;
    }
    return end;
}

export interface JourneyEnd {
    path: string;
    journey: TestSpec;
}

/**
 * The distinct pages validated journeys end on that were not opened by their address (`reached`: bare paths a check or the crawl did open),
 * at most MAX_JOURNEY_END_PAGES: first those whose own check said it could not reach them (`first`), then the rest, each in the journeys'
 * order. The home page is always opened directly.
 */
export function journeyEnds(journeys: readonly TestSpec[], origin: string, reached: ReadonlySet<string>, first: ReadonlySet<string> = new Set()): JourneyEnd[] {
    const ends = journeys.flatMap((journey) => {
        const path = journeyEndPath(journey, origin);
        return path && path !== "/" && !reached.has(path) ? [{ path, journey }] : [];
    });
    const out = new Map<string, JourneyEnd>();
    for (const end of [...ends.filter((e) => first.has(e.path)), ...ends.filter((e) => !first.has(e.path))]) {
        if (out.size >= MAX_JOURNEY_END_PAGES) break;
        if (!out.has(end.path)) out.set(end.path, end);
    }
    return [...out.values()];
}

/** A check of one page (its address check, then its own steps) made to open the page through a journey: the journey's steps first. */
export function throughJourney(check: DraftSpec, { path, journey }: JourneyEnd): DraftSpec {
    const stayed = check.steps.findIndex((s) => s.action === "assert" && s.description?.startsWith(STAYED_PREFIX));
    const via = journey.title.slice(0, 80);
    return {
        ...check,
        title: check.title.replace(/\)$/, `, through "${via}")`),
        description: `${check.description} The page is reached through the journey "${via}", the way a visitor gets there.`,
        priority: journey.priority,
        preconditions: journey.preconditions,
        steps: [...journey.steps, ...stayedStep(path), ...check.steps.slice(stayed + 1)],
        testData: journey.testData,
        // The journey's account (a role's sign-in in its steps, or a saved sign-in) comes with it.
        tags: [...new Set([...check.tags, JOURNEY_END_TAG, ...journey.tags.filter((t) => t.startsWith("role:") || t.startsWith(SAVED_SIGN_IN_TAG))])],
    };
}

/**
 * How a check through a journey is rendered: one whose journey makes records (its test data carries a run tag, cleanup/helper.ts) gets a
 * new tag of its own (the render context's runTag), so it signs up again instead of meeting "already exists" from the journey's own runs.
 */
export function journeyEndRender(render: RenderContext, spec: Pick<TestSpec, "testData">): RenderContext {
    return runTagOf(spec) ? { ...render, runTag: makeRunTag() } : render;
}

/** Accessibility audits of the pages journeys end on (journeyEnds), each through its journey. */
export function journeyEndA11ySpecs(ends: readonly JourneyEnd[], opts: { allRules?: boolean } = {}): DraftSpec[] {
    return ends.map((end) => throughJourney(a11ySpec({ path: end.path, title: "" } as PageModel, "other", "serious", opts.allRules === true), end));
}

/**
 * A check that failed at its stayedStep never reached its page: "not checked, needs a sign-in", a plain failure, never a finding and
 * never repaired (validator.ts classifyFailedRun). Undefined for any other result.
 */
export function notReachedReason(spec: TestSpec, run: ScriptRun): string | undefined {
    if (run.status === "passed" || run.status === "skipped") return undefined;
    const failed = run.steps.find((s) => s.status === "failed");
    const step = failed ? spec.steps[failed.index] : undefined;
    // "url": address steps written before the path was matched from its start.
    if (step?.action !== "assert" || (step.check !== "url" && step.check !== "urlPattern") || !step.description?.startsWith(STAYED_PREFIX)) return undefined;
    const page = pageOf(String(step.expected));
    const landedAt = /Received(?: string)?:\s*"(https?:\/\/[^"\s]+)"/.exec(failed?.error ?? "")?.[1];
    if (spec.tags.includes(JOURNEY_END_TAG)) return `Not checked: after the journey's steps the browser was on ${landedAt ? landedPage(landedAt) : "another page"} instead of ${page}, so this page was not checked.`;
    // Where it landed, from Playwright's message: a page that is not a sign-in page (/checkout sent to /cart) needs a journey, not sign-in details.
    const path = landedAt ? landedPage(landedAt) : undefined;
    if (path && !/log-?in|sign-?in|auth|sso|session/i.test(path)) {
        return `Not checked: opening ${page} as a visitor led to ${path} instead, so this page was not checked. It may need a sign-in, or be reachable only through a journey (for example a cart with something in it).`;
    }
    const why = `Not checked: needs a sign-in. Opening ${page} as a visitor led to another page, most likely the sign-in page, so this page was not checked.`;
    if (spec.tags.includes(SIGNS_IN_TAG)) return `${why} The run signed in, but this page was not among the pages it checked signed in.`;
    return `${why} Add the project's sign-in details or a test account to check it signed in.`;
}

/** Audits of the pages behind a login: sign in as the account, open the page, audit it (same rules as the anonymous audits). */
export function generateSignedInA11ySpecs(plan: SignedInPlan, opts: { allRules?: boolean } = {}): DraftSpec[] {
    return plan.accounts.flatMap(({ account, pages }) =>
        pages.map((p): DraftSpec => {
            const anon = a11ySpec({ path: p.path, title: p.name } as PageModel, "other", "serious", opts.allRules === true);
            return {
                ...anon,
                title: signedInTitle(anon.title.replace(/^Page/, p.label ? `${p.label} page` : "Page"), account),
                priority: p.priority,
                preconditions: signedInPreconditions(account),
                steps: signedInPageSteps(account, plan.form, p.path, anon.steps.slice(1)),
                tags: [...anon.tags, "signed-in", ...savedSignInTags(account)],
            };
        }),
    );
}

function pickPages(model: AppModel, maxPages: number, perTypeScale: number): Array<{ page: PageModel; type: PageType }> {
    // Pages the crawl reached while logged in would redirect a fresh (anonymous) browser to the login
    // page, so their audit would silently test the wrong page; skip them rather than mislabel results.
    const gated = new Set<PageType>(model.authentication.loggedIn ? ["account", "dashboard"] : []);

    // A page whose scripts failed as it loaded is checked first, even one the crawl took for an error page (MM-LIVE B8: /broken was skipped).
    const failing = (p: PageModel) => (p.consoleErrors?.length ?? 0) > 0;
    const candidates = model.pages
        .filter((p) => (p.type !== "error" || failing(p)) && (p.status === 0 || (p.status >= 200 && p.status < 400)))
        .filter((p) => sameOrigin(p, model.origin) && !NON_HTML.test(p.path.split(/[?#]/)[0] ?? ""))
        .map((p) => ({ page: p, type: p.type === "error" ? ("other" as const) : effectiveType(p) }))
        .filter((c) => RANK[c.type] !== undefined && !gated.has(c.type))
        .sort((a, b) => Number(failing(b.page)) - Number(failing(a.page)) || RANK[a.type]! - RANK[b.type]! || a.page.depth - b.page.depth || a.page.path.localeCompare(b.page.path));

    const seenPattern = new Set<string>();
    const perType = new Map<PageType, number>();
    const picked: Array<{ page: PageModel; type: PageType }> = [];
    const leftOut: typeof picked = [];
    for (const c of candidates) {
        if (picked.length >= maxPages) break;
        const key = pattern(c.page.path);
        const used = perType.get(c.type) ?? 0;
        if (seenPattern.has(key)) continue;
        if (used >= (PER_TYPE[c.type] ?? 1) * perTypeScale) {
            if (failing(c.page)) leftOut.push(c);
            continue;
        }
        seenPattern.add(key);
        perType.set(c.type, used + 1);
        picked.push(c);
    }
    // Places still free go to the failing pages the per-type limit left out: they never push out another type of page.
    for (const c of leftOut) {
        const key = pattern(c.page.path);
        if (picked.length >= maxPages) break;
        if (seenPattern.has(key)) continue;
        seenPattern.add(key);
        picked.push(c);
    }
    return picked;
}

function a11ySpec(page: PageModel, type: PageType, threshold: string, allRules: boolean): DraftSpec {
    const name = page.title?.trim() || LABEL[type] || page.path;
    const label = LABEL[type] ? `${LABEL[type]} page` : "Page";
    const steps: Step[] = [
        { action: "navigate", url: page.path || "/", description: `Open ${page.path || "/"}` },
        ...stayedStep(page.path || "/"),
        {
            action: "assert",
            check: "a11y",
            expected: threshold,
            description: `No WCAG 2.1 A/AA violations of "${threshold}" impact or above`,
        },
    ];
    return {
        title: `${label} has no ${threshold}+ accessibility violations (${page.path || "/"})`,
        description: `Automated axe-core audit of "${name}" against WCAG 2.0/2.1 levels A and AA, and a walk through the page with the Tab key for keyboard traps.`,
        kind: "web",
        category: "Accessibility",
        type: "accessibility",
        priority: PRIORITY[type] ?? "low",
        preconditions: [],
        steps,
        expectedResults: [`No WCAG 2.0/2.1 A or AA violations with "${threshold}" impact or above`],
        testData: {},
        tags: ["a11y", "wcag", A11Y_RULESET, A11Y_KEYBOARD_TAG, ...(allRules ? [A11Y_ALL_RULES_TAG] : [])],
        source: { origin: "a11y-audit" },
    };
}

/**
 * When `run` failed *because of accessibility violations* (the failing step is an a11y assert and
 * its error is the audit's own message) return a concise reason; otherwise undefined — e.g. the page
 * did not load, or a scoping locator was not found, which are ordinary validation failures.
 */
export function a11yFinding(spec: TestSpec, run: ScriptRun): string | undefined {
    if (run.status !== "failed") return undefined;
    const step = run.failedStepIndex >= 0 ? spec.steps[run.failedStepIndex] : undefined;
    const isA11yStep = (s: Step | undefined) => s?.action === "assert" && s.check === "a11y";
    // failedStepIndex is -1 only when Playwright reported no numbered steps; then rely on the message alone.
    if (step ? !isA11yStep(step) : !spec.steps.some(isA11yStep)) return undefined;
    // The runner cuts a step's error at 800 characters and the test's at 2000 (validation/runner.ts): an audit's five rules with their
    // elements pass 800, so the test's copy of the same message keeps the rules the step's lost.
    const own = (text: string | undefined) => ownMessage(text ?? "", A11Y_FAILURE_PREFIX);
    const [fromStep, fromTest] = [own(run.steps.find((s) => s.index === run.failedStepIndex)?.error), own(run.error)];
    const message = (fromTest && fromTest.length > (fromStep?.length ?? 0) ? fromTest : fromStep)?.slice(0, 2000);
    if (message === undefined) return undefined;
    // An audit that keeps every rule (A11Y_ALL_RULES_TAG) noted them all: they follow the message, whatever their impact.
    const all = run.notes?.indexOf(A11Y_ALL_RULES_PREFIX) ?? -1;
    return all < 0 ? message : [message, A11Y_ALL_RULES_PREFIX, ...run.notes!.slice(all + 1).filter((l) => l.startsWith("- ") || l === A11Y_NEEDS_REVIEW_PREFIX)].join("\n");
}
