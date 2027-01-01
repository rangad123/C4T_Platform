/**
 * The responsive engine (brief §4A–E): opens each key page at each chosen viewport in Chromium with the size's real emulation, waits for
 * it to settle, measures layout defects in the DOM, presses the menu, dropdowns, dialogs, tabs and fields at a phone and a tablet size,
 * and probes either side of the app's own CSS breakpoints. The result is one `responsive-report` artifact (./types.ts) plus screenshots.
 *
 * Infrastructure never becomes a finding: a browser that cannot start, a context that cannot be made or a page that does not open is a
 * `notTested` entry with its reason, and the report lists only the pages and viewports that really ran.
 */
import { devices, type Browser, type BrowserContext, type BrowserContextOptions, type Page } from "playwright";
import { throwIfAborted, type EngineContext } from "../context.js";
import { launchChromium } from "../discovery/browser.js";
import { guardedContext } from "../discovery/guard-proxy.js";
import { shootPage, type ShotLimits } from "../frames/shoot.js";
import { RESPONSIVE_VIEWPORT_IDS, VARIANTS, isSizeVariant, type SizeVariantId } from "../validation/variants.js";
import { discoverBreakpoints, probeEdges } from "./breakpoints.js";
import { hiddenOnPurpose, inventory, issueKey, measureStable, type Inventory, type RawIssue } from "./detect.js";
import { checkDialogs, checkDropdowns, checkForms, checkNavigation, checkTabs, plainDialogButtons, type InteractionIssue, type Shoot } from "./interactions.js";
import { openSettled, stabilise, withOutline } from "./settle.js";
import { MAX_JOURNEY_END_PAGES, barePath, hashRoute } from "../a11y/specs.js";
import type { Step } from "../spec/schema.js";
import { executeStep, runtimeData } from "../web/interpreter.js";
import { runTagOf } from "../cleanup/helper.js";
import { RESPONSIVE_REPORT_KIND, type ResponsiveFinding, type ResponsiveKind, type ResponsiveReport, type ViewportRef } from "./types.js";

export * from "./types.js";

export interface ResponsiveDeps {
    baseUrl: string;
    /** Paths of the key pages, e.g. "/" and "/pricing". */
    paths: string[];
    sink: {
        saveTextArtifact(kind: string, name: string, content: string): Promise<void>;
        saveImageArtifact?(kind: "screenshot", name: string, jpeg: Uint8Array): Promise<string | undefined>;
    };
    headless?: boolean;
    /** Size ids (variants.ts SIZE_VARIANT_IDS). Default: the eight responsive viewports. */
    viewports?: string[];
    /** The run's browser (the runner's chosen one). Absent: Chromium is started here and closed at the end. */
    browser?: Browser;
    /** Values covered in every screenshot (shootPage). */
    secrets?: readonly string[];
    /**
     * Key pages a visitor cannot open. Measured with `storageState` (the run's saved sign-in) when there is one; never a new sign-in.
     * Without one they are named in the report's coverage notes as not measured.
     */
    signedIn?: { paths: string[]; storageState?: BrowserContextOptions["storageState"] };
    /** The project allows data changes: plain buttons may be pressed to find their dialogs (a plain button may change data). */
    pressPlainButtons?: boolean;
    /**
     * Pages a visitor reaches only through a validated journey (a11y/specs.ts journeyEnds): each journey is replayed once at Laptop size,
     * and its page is then measured at every size with the browser state the journey left (its cookies and storage: a cart with something
     * in it). At most MAX_JOURNEY_END_PAGES.
     */
    journeys?: Array<{ path: string; title: string; steps: Step[]; testData: Record<string, string>; credentials?: { username: string; password: string; totpSecret?: string } }>;
}

type Vp = ViewportRef & { label: string; isMobile: boolean; hasTouch: boolean; deviceScaleFactor: number; userAgent?: string };
export type Occurrence = { path: string; vp: ViewportRef; issue: RawIssue; steps: string[]; evidence: string[]; url: string };

/** A layout defect must be readable in its picture: a 1920 px page at the Explorer view's 640 px leaves its text unreadable. */
export const RESPONSIVE_SHOT_LIMITS: ShotLimits = { maxWidth: 1280, maxBytes: 300 * 1024, qualities: [75, 60, 45] };
/** Pages probed either side of each breakpoint edge (each costs two measurements per edge): the first measured ones, signed-in ones too. */
export const MAX_PROBE_PAGES = 8;
/** Signed-in key pages measured at most (each costs a load per size). */
export const MAX_SIGNED_IN_PAGES = 5;
type StorageState = BrowserContextOptions["storageState"];
const firstLine = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/\u001b\[[0-9;]*m/g, "").split("\n").find((l) => l.trim())?.trim().slice(0, 300) ?? "unknown error";
const slug = (path: string) => (path.replace(/[?#].*$/, "").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "home").slice(0, 50);
export const shotName = (path: string, vp: ViewportRef, step: number) => `${slug(path)}__${vp.id}-${vp.width}x${vp.height}__step${step}.jpg`;

export function resolveViewports(ids: readonly string[] | undefined): Vp[] {
    const chosen = (ids?.length ? ids : RESPONSIVE_VIEWPORT_IDS).filter((v): v is SizeVariantId => isSizeVariant(v));
    return [...new Set(chosen)]
        .map((id) => {
            const d = VARIANTS[id];
            const e = d.emulation ?? { isMobile: false, hasTouch: false, deviceScaleFactor: 1 };
            return { id, label: d.label, ...d.viewport, ...e, ...(e.isMobile ? { userAgent: devices[d.device]?.userAgent } : {}) };
        })
        .sort((a, b) => a.width - b.width);
}

/** The phone and tablet sizes where the controls are pressed (brief §4C "representative"): Standard mobile and Tablet portrait when chosen. */
function interactiveIds(vps: readonly Vp[]): Set<string> {
    const phones = vps.filter((v) => v.isMobile && v.width < 600);
    const tablets = vps.filter((v) => v.isMobile && v.width >= 600);
    const pick = (list: Vp[], want: string) => list.find((v) => v.id === want) ?? list[0];
    return new Set([pick(phones, "mobile-m"), pick(tablets, "tablet-p")].filter((v): v is Vp => Boolean(v)).map((v) => v.id));
}

const newContext = (browser: Browser, vp: Vp, storageState?: StorageState) =>
    guardedContext(browser, { viewport: { width: vp.width, height: vp.height }, isMobile: vp.isMobile, hasTouch: vp.hasTouch, deviceScaleFactor: vp.deviceScaleFactor, reducedMotion: "reduce", ...(vp.userAgent ? { userAgent: vp.userAgent } : {}), ...(storageState ? { storageState } : {}) });

export async function runResponsiveChecks(ctx: EngineContext, deps: ResponsiveDeps): Promise<ResponsiveReport> {
    const vps = resolveViewports(deps.viewports);
    const gated = [...new Set(deps.signedIn?.paths ?? [])].filter((p) => !deps.paths.includes(p));
    const signedPaths = deps.signedIn?.storageState ? gated.slice(0, MAX_SIGNED_IN_PAGES) : [];
    /** The anonymous pages, then the signed-in ones in a context carrying the run's saved sign-in. */
    const sets: Array<{ paths: string[]; storageState?: StorageState }> = [{ paths: deps.paths }, ...(signedPaths.length ? [{ paths: signedPaths, storageState: deps.signedIn!.storageState }] : [])];
    const report: ResponsiveReport = {
        version: 1,
        viewports: vps.map(({ id, label, width, height, isMobile, hasTouch, deviceScaleFactor }) => ({ id, label, width, height, isMobile, hasTouch, deviceScaleFactor })),
        pages: [...deps.paths.map((path) => ({ path, tested: [], notTested: [] })), ...signedPaths.map((path) => ({ path, tested: [], notTested: [], signedIn: true as const }))],
        findings: [],
        coverageNotes: [],
    };
    // Never a silent gap: signed-in pages that were not measured are said so.
    if (gated.length > signedPaths.length) {
        const left = gated.length - signedPaths.length;
        report.coverageNotes!.push(signedPaths.length ? `Signed-in pages not measured: ${left} more page(s) behind the sign-in were left out (at most ${MAX_SIGNED_IN_PAGES} are measured).` : `Signed-in pages not measured: ${left} key page(s) need a sign-in. The layout checks open them with a saved browser session or the session the exploration signed in with, and this run has neither, so only pages a visitor can open were checked.`);
    }
    const pageOf = (path: string) => report.pages.find((p) => p.path === path)!;
    const notTested = (path: string, viewport: string, reason: string) => pageOf(path).notTested.push({ viewport, reason });
    const occurrences: Occurrence[] = [];
    let plainSkipped = false;
    const save = async (name: string, page: Page, selector?: string) => {
        if (!deps.sink.saveImageArtifact) return undefined;
        const shot = await withOutline(page, selector, () => shootPage(page, deps.secrets ?? [], RESPONSIVE_SHOT_LIMITS)).catch(() => null);
        return shot ? await deps.sink.saveImageArtifact("screenshot", name, shot.jpeg).catch(() => undefined) : undefined;
    };
    const urlOf = (path: string) => new URL(path, deps.baseUrl).toString();

    let browser = deps.browser;
    const own = !browser;
    if (!browser) {
        try {
            browser = await launchChromium(deps.headless ?? ctx.config.HEADLESS);
        } catch (e) {
            const reason = `The browser could not be started on the computer that runs this agent: ${firstLine(e)}`;
            for (const p of report.pages) for (const v of vps) notTested(p.path, v.id, reason);
            return finish(ctx, deps, report, occurrences);
        }
    }
    // Pages reached only through a journey: the journey once, then its page measured like a signed-in one, with the state it left.
    const taken = new Set(report.pages.map((p) => p.path));
    for (const j of (deps.journeys ?? []).filter((j) => !taken.has(j.path)).slice(0, MAX_JOURNEY_END_PAGES)) {
        throwIfAborted(ctx.signal);
        // A journey that makes records (its data carries a run tag) is not replayed: this replay has no cleanup, so every run would leave an
        // account or an order behind. Its page is still checked through the journey's own generated tests, which clean up.
        const state = runTagOf(j) ? "the journey creates records and this check could not remove them again" : await replayJourney(browser, j, deps.baseUrl);
        if (typeof state === "string") report.coverageNotes!.push(`Not measured: ${j.path}, reached only through the journey "${j.title.slice(0, 80)}", because ${state}.`);
        else {
            sets.push({ paths: [j.path], storageState: state });
            report.pages.push({ path: j.path, tested: [], notTested: [] });
            report.coverageNotes!.push(`Measured through a journey: ${j.path}, reached the way the journey "${j.title.slice(0, 80)}" reaches it.`);
        }
    }
    const interactive = interactiveIds(vps);
    /** Desktop sizes first (widest first), so the reference (navigation links, key content) is known before the phone and tablet sizes, smallest first. */
    const order = [...vps.filter((v) => !v.isMobile).sort((a, b) => b.width - a.width), ...vps.filter((v) => v.isMobile)];
    const reference = new Map<string, Inventory>();
    /** Script errors each page reports at desktop size: one also at a phone or tablet size is the UX agent's, not a layout finding. */
    const desktopSeen = new Map<string, Set<string>>();
    const desktopErrors = (path: string) => desktopSeen.get(path) ?? desktopSeen.set(path, new Set()).get(path)!;
    let breakpoints: { edges: number[]; source: "css" | "fallback" } | undefined;
    try {
        // No desktop size chosen: the reference is taken at Laptop size, which is not itself reported as tested.
        if (!vps.some((v) => !v.isMobile)) {
            const ref = resolveViewports(["laptop"])[0]!;
            for (const set of sets) await withContext(browser, ref, set.storageState, async (context) => {
                for (const path of set.paths) {
                    const page = await context.newPage();
                    page.on("pageerror", (e) => desktopErrors(path).add(errorText(e)));
                    try {
                        const r = await openSettled(page, urlOf(path));
                        if (r && r.status() < 400) {
                            reference.set(path, await inventory(page));
                            breakpoints ??= await discoverBreakpoints(page);
                        }
                    } catch {
                        /* the measured sizes record the page's own failure */
                    } finally {
                        await page.close().catch(() => undefined);
                    }
                }
            }).catch(() => undefined);
        }
        for (const vp of order) for (const set of sets) {
            throwIfAborted(ctx.signal);
            const made = await withContext(browser, vp, set.storageState, async (context) => {
                for (const path of set.paths) {
                    throwIfAborted(ctx.signal);
                    const page = await context.newPage();
                    const url = urlOf(path);
                    const thrown: string[] = [];
                    page.on("pageerror", (e) => thrown.push(errorText(e)));
                    try {
                        let opened;
                        try {
                            opened = await openSettled(page, url);
                        } catch (e) {
                            notTested(path, vp.id, `The page did not open at this size: ${firstLine(e)}`);
                            continue;
                        }
                        const status = opened?.status() ?? 0;
                        if (status >= 400) {
                            notTested(path, vp.id, `The page answered HTTP ${status}, so its layout was not checked.`);
                            continue;
                        }
                        // Sent elsewhere (a sign-in page, or a checkout back to the cart): measuring it would report the other page's
                        // layout as this page's, a false clean result.
                        const left = await ledElsewhere(page, url);
                        if (left) {
                            notTested(path, vp.id, left);
                            continue;
                        }
                        if (!vp.isMobile && !reference.has(path)) reference.set(path, await inventory(page));
                        if (!vp.isMobile) breakpoints ??= await discoverBreakpoints(page);
                        const base = [`Open ${url} in Chromium at ${vp.width}×${vp.height}${vp.isMobile ? ` with phone or tablet emulation (touch, pixel ratio ${vp.deviceScaleFactor})` : ""}`, "Wait for the page to finish loading"];
                        const shot = await save(shotName(path, vp, 0), page);
                        if (shot) (pageOf(path).shots ??= {})[vp.id] = shot;
                        const found: Array<RawIssue & { steps?: string[]; evidence?: string }> = await measureStable(page, { touch: vp.hasTouch });
                        if (vp.isMobile) found.push(...(await hiddenContent(page, reference.get(path))));
                        /** A picture is kept when this is the defect's smallest size so far (the finding's own viewport). */
                        const smallestYet = (issue: RawIssue) => {
                            const seen = occurrences.filter((o) => o.path === path && groupKey(o.issue) === groupKey(issue)).map((o) => o.vp.width);
                            return !seen.length || vp.width < Math.min(...seen);
                        };
                        /** Script errors already named in an interaction defect's words. */
                        const told = new Set<string>();
                        const loaded = thrown.length;
                        if (interactive.has(vp.id)) {
                            // Interaction defects are pictured when seen (the menu open, the dialog shown), with the culprit outlined.
                            const shoot: Shoot = async (i) => (smallestYet(i) ? save(shotName(path, vp, base.length + i.steps.length), page, i.selector) : undefined);
                            // A script error while a check pressed things (not one the page already threw as it loaded) says why a menu or dialog failed.
                            const onLoad = new Set(thrown);
                            const during = async (check: () => Promise<InteractionIssue[]>) => {
                                const from = thrown.length;
                                const got = await check();
                                const said = [...new Set(thrown.slice(from))].filter((m) => !onLoad.has(m)).slice(0, 3);
                                if (said.length) for (const i of got) i.detail += ` The page reported: ${said.join("; ")}`;
                                if (got.length) for (const m of said) told.add(m);
                                return got;
                            };
                            const acts: InteractionIssue[] = [
                                ...(await during(() => checkNavigation(page, url, reference.get(path)?.navLinks ?? [], shoot))),
                                ...(await during(() => checkDropdowns(page, url, shoot))),
                                ...(await during(() => checkDialogs(page, url, deps.pressPlainButtons === true, shoot))),
                                ...(await during(() => checkTabs(page, url, shoot))),
                                ...(found.some((f) => f.kind === "form-unusable") ? [] : await during(() => checkForms(page, shoot))),
                            ];
                            if (!deps.pressPlainButtons && (await plainDialogButtons(page, 1)).length) plainSkipped = true;
                            // The presses changed the page (a tab left selected, a menu open): the static defects are pictured as loaded.
                            if (found.length) {
                                await page.goto(url, { waitUntil: "load" }).catch(() => undefined);
                                await stabilise(page);
                            }
                            found.push(...acts);
                        }
                        if (!vp.hasTouch) for (const m of thrown) desktopErrors(path).add(m);
                        else {
                            const own = [...new Set(thrown)].filter((m) => !told.has(m) && !desktopErrors(path).has(m) && !SCRIPT_NOISE.test(m));
                            if (own.length) found.push(scriptError(own, own.some((m) => thrown.indexOf(m) >= loaded)));
                        }
                        const ref = { id: vp.id, width: vp.width, height: vp.height };
                        for (const issue of found) {
                            // The meta viewport is the site's template: one finding per site, at the first page that shows it.
                            if (issue.kind === "meta-viewport" && occurrences.some((o) => o.issue.kind === "meta-viewport" && o.path !== path)) continue;
                            const steps = [...base, ...(issue.steps ?? [`Look at ${issue.name}${issue.selector ? ` (${issue.selector})` : ""}`])];
                            // With the culprit outlined.
                            const id = smallestYet(issue) ? (issue.steps ? issue.evidence : await save(shotName(path, vp, steps.length), page, issue.selector)) : undefined;
                            occurrences.push({ path, vp: ref, issue, steps, evidence: id ? [id] : [], url });
                        }
                        pageOf(path).tested.push(vp.id);
                    } catch (e) {
                        if (ctx.signal?.aborted) throw e;
                        notTested(path, vp.id, `The checks stopped on this page at this size: ${firstLine(e)}`);
                    } finally {
                        await page.close().catch(() => undefined);
                    }
                }
            });
            if (made !== true) for (const path of set.paths) if (!pageOf(path).tested.includes(vp.id) && !pageOf(path).notTested.some((n) => n.viewport === vp.id)) notTested(path, vp.id, `A browser window of this size could not be opened: ${made}`);
        }
        if (breakpoints) {
            const probed = probeEdges(breakpoints.edges, vps.map((v) => v.width));
            // Anonymous pages first, then the signed-in ones (with the run's saved sign-in), as many as MAX_PROBE_PAGES allows.
            const tested = sets.map((set) => ({ ...set, paths: set.paths.filter((p) => pageOf(p).tested.length) }));
            let room = MAX_PROBE_PAGES;
            const picked = tested.map((set) => {
                const paths = set.paths.slice(0, room);
                room -= paths.length;
                return { ...set, paths };
            });
            const all = tested.reduce((n, set) => n + set.paths.length, 0);
            const probedPages = MAX_PROBE_PAGES - room;
            if (probed.length && all > probedPages) report.coverageNotes!.push(`Breakpoint edges (${probed.join(", ")}px) were probed on ${probedPages} of the ${all} measured page(s) only.`);
            // `pages`: whose edges this run looked at; their older runs' edge findings give way to this run's (agent-outcomes/responsive-ui.ts).
            report.breakpoints = { ...breakpoints, probed, pages: await probePages(browser, probed, picked, urlOf, occurrences, ctx.signal) };
        }
    } finally {
        if (own) await browser.close().catch(() => undefined);
    }
    if (plainSkipped) report.coverageNotes!.push("Dialogs behind plain buttons were not tried, because data changes are off for this project.");
    return finish(ctx, deps, report, occurrences);
}

/**
 * Why the page was not measured when it left the address it was opened at: for a sign-in page (a password field), or for a page that is
 * not under it (a checkout sent back to the cart). A move under it (/docs to /docs/intro) or to a locale version is still this page.
 */
export async function ledElsewhere(page: Page, url: string): Promise<string | undefined> {
    // On a hash-routed app the hash route is the page (/#/basket sent to /#/login has left it); one opened without a route keeps to its path.
    const routed = hashRoute(new URL(url).hash) !== "";
    const at = (u: string) => new URL(u).pathname.replace(/\/+$/, "") + (routed ? hashRoute(new URL(u).hash) : "");
    // A leading locale segment ("/en", "/de-DE", "/pt_br"): /products moving to /en/products, or /en/x to /de/x, stays on the page.
    const unlocal = (p: string) => p.replace(/^\/[a-z]{2}(?:[-_](?:[a-z]{2}|[a-z]{4}|\d{3}))?(?=\/)/i, "");
    const want = unlocal(at(url));
    const landedAt = unlocal(at(page.url()));
    if (landedAt === want) return undefined;
    const landed = new URL(page.url()).pathname + (routed ? hashRoute(new URL(page.url()).hash) : "");
    if ((await page.locator("input[type=password]:visible").count().catch(() => 0)) > 0) return `Opening it led to the sign-in page ${landed} instead, so its own layout was not checked.`;
    // The home page moving to a bare locale (/en) is still the home page.
    if (want ? landedAt.startsWith(`${want}/`) : /^\/[a-z]{2}(?:[-_][a-z0-9]{2,4})?$/i.test(landedAt)) return undefined;
    return `Opening it led to ${landed} instead, so its own layout was not checked. It may need a sign-in, or be reachable only through a journey (for example a cart with something in it).`;
}

/** Replay a journey's steps in a fresh Laptop-size window: the browser state it left on its page, or why there is none. */
async function replayJourney(browser: Browser, j: NonNullable<ResponsiveDeps["journeys"]>[number], baseUrl: string): Promise<StorageState | string> {
    let out: StorageState | string = "the journey could not be replayed";
    const made = await withContext(browser, resolveViewports(["laptop"])[0]!, undefined, async (context) => {
        const page = await context.newPage();
        try {
            const data = runtimeData(j.testData, j.credentials);
            for (const step of j.steps) await executeStep(page, step, data, baseUrl);
            const at = new URL(page.url()).pathname;
            out = barePath(at) === barePath(j.path) ? await context.storageState() : `the journey ended on ${at} this time`;
        } catch (e) {
            out = `the journey stopped: ${firstLine(e)}`;
        } finally {
            await page.close().catch(() => undefined);
        }
    });
    return made === true ? out : `a browser window could not be opened: ${made}`;
}

const errorText = (e: unknown) => String(e).replace(/\s+/g, " ").slice(0, 140);
/** Not the page's defect: the browser's resize notice, and an error from another site's script that the browser hides. */
const SCRIPT_NOISE = /ResizeObserver loop|(?:^|: )Script error\.?$/i;

/** Script errors the page reports at a phone or tablet size and not at desktop size (`pressed`: some came while its controls were pressed). */
export function scriptError(messages: readonly string[], pressed: boolean): InteractionIssue {
    const n = messages.length;
    return {
        kind: "script-error",
        name: "the page's scripts",
        severity: "medium",
        // One size only may be chance (a load race, a third-party widget): high once another size shows it too (layoutFindings).
        confidence: "medium",
        detail: `At this size the page reported ${n === 1 ? "a script error" : `${n} script errors`} that it ${pressed ? "did not report when loaded" : "does not report"} at desktop size${pressed ? ", some while its menu, dropdowns, dialogs or tabs were pressed" : ""}: ${messages.slice(0, 3).join("; ")}${n > 3 ? ` and ${n - 3} more` : ""}.`,
        steps: [pressed ? "Press the menu, dropdowns, dialogs and tabs, with the browser's console open" : "Look at the browser's console"],
    };
}

/** Run `fn` in a fresh context of this size; answers true, or the reason the context could not be made. */
async function withContext(browser: Browser, vp: Vp, storageState: StorageState | undefined, fn: (c: BrowserContext) => Promise<void>): Promise<true | string> {
    // Private addresses refused (BLOCK_PRIVATE_TARGETS): the context keeps to the address guard, as the run's own sessions do.
    let context: BrowserContext;
    try {
        context = await newContext(browser, vp, storageState);
    } catch (e) {
        return firstLine(e);
    }
    try {
        await fn(context);
        return true;
    } finally {
        await context.close().catch(() => undefined);
    }
}

/** Detector 11: headings and fields seen at desktop that are gone at this size, and not behind a closed menu, tab or section. */
async function hiddenContent(page: Page, ref: Inventory | undefined): Promise<RawIssue[]> {
    if (!ref) return [];
    const here = new Set((await inventory(page)).keyContent);
    const missing: string[] = [];
    for (const k of ref.keyContent) if (!here.has(k) && !(await hiddenOnPurpose(page, k))) missing.push(k);
    if (!missing.length) return [];
    const words = missing.slice(0, 5).map((k) => `${k.startsWith("heading:") ? "heading" : "field"} "${k.slice(k.indexOf(":") + 1)}"`);
    return [{ kind: "hidden-content", name: words[0]!, severity: missing.some((k) => k.startsWith("field:")) ? "high" : "medium", confidence: "medium", detail: `At desktop size the page shows ${words.join(", ")}${missing.length > 5 ? ` and ${missing.length - 5} more` : ""}; at this size ${missing.length > 1 ? "they are" : "it is"} not shown and no menu, tab or collapsed section holds ${missing.length > 1 ? "them" : "it"}.` }];
}

/** Probes every edge on every page; answers the pages measured at all of them (one that failed to open at an edge was not looked at there). */
export async function probePages(browser: Browser, probed: readonly number[], sets: ReadonlyArray<{ paths: string[]; storageState?: StorageState }>, urlOf: (p: string) => string, out: Occurrence[], signal?: AbortSignal): Promise<string[]> {
    let pages = sets.flatMap((set) => set.paths);
    for (const b of probed)
        for (const set of sets) {
            throwIfAborted(signal);
            if (!set.paths.length) continue;
            const measured = await probeEdge(browser, b, set.paths, urlOf, out, set.storageState).catch(() => [] as string[]);
            pages = pages.filter((p) => !set.paths.includes(p) || measured.includes(p));
        }
    return pages;
}

/** Detector 17: the static detectors at B−1 and at B; a defect on one side only is a breakpoint transition defect. Answers the pages measured. */
async function probeEdge(browser: Browser, b: number, paths: readonly string[], urlOf: (p: string) => string, out: Occurrence[], storageState?: StorageState): Promise<string[]> {
    const measured: string[] = [];
    const mobile = b - 1 < 1024;
    const vp: Vp = { id: `edge-${b}`, label: `Around ${b}px`, width: b - 1, height: mobile ? 1024 : 800, isMobile: mobile, hasTouch: mobile, deviceScaleFactor: mobile ? 2 : 1, ...(mobile ? { userAgent: devices["Galaxy Tab S4"]?.userAgent } : {}) };
    await withContext(browser, vp, storageState, async (context) => {
        for (const path of paths) {
            const page = await context.newPage();
            try {
                if (((await openSettled(page, urlOf(path)))?.status() ?? 0) >= 400) continue;
                // Sent elsewhere (a session that expired since): the other page's layout is not this page's.
                if (await ledElsewhere(page, urlOf(path))) continue;
                const below = await measureStable(page, { touch: mobile });
                await page.setViewportSize({ width: b, height: vp.height });
                await stabilise(page);
                const at = await measureStable(page, { touch: mobile });
                measured.push(path);
                const has = (list: RawIssue[], i: RawIssue) => list.some((x) => issueKey(x) === issueKey(i));
                const sides: Array<[RawIssue, number, number]> = [...below.filter((i) => !has(at, i)).map((i) => [i, b - 1, b] as [RawIssue, number, number]), ...at.filter((i) => !has(below, i)).map((i) => [i, b, b - 1] as [RawIssue, number, number])];
                for (const [i, w, other] of sides) {
                    if (i.kind === "tap-target") continue;
                    const already = out.some((o) => o.path === path && groupKey(o.issue) === groupKey(i));
                    if (already) continue; // the fixed sizes already report it
                    out.push({
                        path,
                        url: urlOf(path),
                        vp: { id: `edge-${w}`, width: w, height: vp.height },
                        issue: { ...i, kind: "breakpoint-transition", detail: `At ${w}px, ${w < other ? `just below the ${b}px layout change` : `right at the ${b}px layout change`}: ${i.detail} At ${other}px this does not happen.`, name: i.name, severity: i.severity === "low" ? "low" : "medium" },
                        steps: [`Open ${urlOf(path)} in Chromium at ${w}×${vp.height}`, "Wait for the page to finish loading", `Look at ${i.name}${i.selector ? ` (${i.selector})` : ""}`, `Resize to ${other}px wide and compare`],
                        evidence: [],
                    });
                }
            } catch {
                /* a probe that cannot run says nothing about the app; the fixed sizes carry coverage */
            } finally {
                await page.close().catch(() => undefined);
            }
        }
    });
    return measured;
}

const groupKey = (i: RawIssue) => `${i.kind}|${i.selector ?? i.name}`;
const RANK = { critical: 0, high: 1, medium: 2, low: 3 } as const;

const TEXT: Record<ResponsiveKind, { title: (n: string) => string; expected: string; impact: string; remediation: string }> = {
    "overflow-x": { title: () => "The page scrolls sideways", expected: "The page fits the screen width; nothing makes it scroll sideways.", impact: "Visitors must pan sideways to read or reach content, and the page looks broken.", remediation: "Find the element wider than the screen and let it shrink: max-width: 100%, flexible widths instead of fixed ones, wrapping long words (overflow-wrap: anywhere)." },
    offscreen: { title: (n) => `${cap(n)} is cut off at the screen edge`, expected: "All text and controls are inside the screen or in a part that scrolls.", impact: "Part of the content cannot be seen or tapped at all, because the page cannot scroll to it.", remediation: "Do not hide overflow on html or body to mask wide content; make the element fit, or put it in a container with overflow-x: auto." },
    overlap: { title: (n) => `${cap(n)} is covered by another element`, expected: "Every control can be seen and tapped on its own.", impact: "A tap on the control hits something else, so the action cannot be taken.", remediation: "Check absolute and negative-margin positioning at this width; let the elements stack or wrap instead of overlapping." },
    "clipped-text": { title: (n) => `The text of ${n} is cut off`, expected: "Labels, headings and buttons show their whole text, or the full text is available (title or aria-label).", impact: "Visitors cannot read the whole label and may not understand the control.", remediation: "Let the box grow or wrap (remove the fixed width or height, or overflow: hidden), or shorten the text at small sizes." },
    "nav-broken": { title: () => "The navigation cannot be used at this size", expected: "At small sizes the site's navigation is reachable, usually through a menu button that opens and closes.", impact: "Visitors cannot get to the other pages of the site.", remediation: "Give small screens a working menu button (aria-expanded, aria-controls) that shows the links on the screen and closes with Escape or the button." },
    "media-overflow": { title: (n) => `${cap(n)} is wider than its space`, expected: "Images, videos and embeds fit their container.", impact: "The media is cut off or makes the page scroll sideways.", remediation: "Give media max-width: 100% and height: auto, and use responsive embeds (aspect-ratio) instead of fixed sizes." },
    "image-scaling": { title: (n) => `${cap(n)} is shown at the wrong scale`, expected: "Images keep their proportions and are sharp at this size.", impact: "The image looks stretched, squashed or blurred.", remediation: "Set only one of width or height (height: auto), or object-fit: cover/contain; serve a larger image through srcset for dense screens." },
    "fixed-covers": { title: () => "Fixed bars cover much of the screen", expected: "Headers, footers and banners that stay on screen leave most of it for content.", impact: "Little of the page is visible at a time, and content may hide behind the bars.", remediation: "Make the bars shorter on small screens, let them scroll away, or give banners a close button." },
    "modal-overflow": { title: () => "A dialog does not fit the screen", expected: "A dialog fits the screen, or scrolls inside, so its buttons can be reached.", impact: "Visitors cannot reach the dialog's buttons to confirm or close it.", remediation: "Limit the dialog to the screen (max-height: 100dvh) and let its body scroll (overflow-y: auto)." },
    "form-unusable": { title: (n) => `The form field ${n} is hard to use`, expected: "Form fields are on the screen, wide enough to read and can be tapped.", impact: "Visitors cannot fill in the form comfortably, or at all.", remediation: "Let fields take the container's width (width: 100%) and stack labels above fields at small sizes." },
    "table-breaks": { title: () => "A table runs off the screen", expected: "A wide table scrolls sideways inside its own area, or is rearranged for small screens.", impact: "Columns are cut off or the whole page scrolls sideways.", remediation: "Wrap the table in a container with overflow-x: auto, or show the rows as cards at small sizes." },
    "tap-target": { title: () => "Controls are too small to tap", expected: "Controls are at least 24×24 px, or spaced so a 24 px circle on each does not touch another (WCAG 2.5.8).", impact: "Visitors tap the wrong control or have to try several times.", remediation: "Give small controls more padding or more space between them on touch screens (44×44 px is the comfortable size)." },
    "hidden-content": { title: () => "Content is missing at this size", expected: "Content shown on desktop is also available at this size, perhaps behind a menu, tab or expandable section.", impact: "Visitors on this screen cannot see or use that part of the page.", remediation: "Do not hide important content with display: none at small sizes; move it, collapse it behind a visible control, or rearrange it." },
    "small-text": { title: () => "Most of the text is too small to read", expected: "On a phone or tablet at least 60% of the visible text is 12px or larger.", impact: "Visitors have to zoom in to read the page.", remediation: "Use a base font size of at least 16px on small screens and avoid sizes under 12px for body text." },
    "meta-viewport": { title: () => "The page is not set up for phone screens", expected: 'The page has <meta name="viewport" content="width=device-width, initial-scale=1"> and lets people zoom.', impact: "Phones show the page shrunk to a desktop width, or people cannot zoom in to read it.", remediation: 'Add <meta name="viewport" content="width=device-width, initial-scale=1"> and remove user-scalable=no and maximum-scale below 2.' },
    "script-error": { title: () => "A script fails at this size", expected: "The page's scripts run without errors at every screen size, also when its menu, dropdowns, dialogs and tabs are pressed.", impact: "Something the page does only on phones and tablets (a menu, a slider, a form) may not work, and the page shows no sign of why.", remediation: "Open the page at this size with the browser's console open and fix the error: look at code that runs only on small or touch screens (matchMedia, innerWidth checks, touch handlers) and at the handlers of the controls that were pressed." },
    "breakpoint-transition": { title: () => "The layout breaks between two screen sizes", expected: "The layout works at every width, including just below and at the app's own layout change.", impact: "Visitors whose screen is that width see a broken layout.", remediation: "Check the media query at this edge: the rules either side must overlap without a gap (for example max-width: 767.98px with min-width: 768px)." },
};
const cap = (s: string) => (s.startsWith('"') ? s : s.charAt(0).toUpperCase() + s.slice(1));

/** Each defect once, smallest size first, worst first; the ids RSP-001… follow that order. */
export function layoutFindings(occ: readonly Occurrence[]): ResponsiveFinding[] {
    // The same element with the same defect on several pages (a shared header or footer) is one finding that lists the pages. Without
    // a selector there is no element to match, so each page keeps its own.
    const groups = new Map<string, Occurrence[]>();
    for (const o of occ) {
        const k = o.issue.selector ? `${groupKey(o.issue)}|${o.issue.name}` : `${o.path}|${groupKey(o.issue)}`;
        groups.set(k, [...(groups.get(k) ?? []), o]);
    }
    const findings: Omit<ResponsiveFinding, "id">[] = [...groups.values()].map((all) => {
        all.sort((a, b) => a.vp.width - b.vp.width || a.path.localeCompare(b.path));
        const o = all[0]!;
        const list = all.filter((x) => x.path === o.path);
        const pagesElse = [...new Set(all.map((x) => x.path))].filter((p) => p !== o.path).sort();
        const alsoOn = pagesElse.map((p) => ({ path: p, viewports: [...new Set(all.filter((x) => x.path === p).map((x) => x.vp.id))] }));
        const t = TEXT[o.issue.kind];
        const worst = all.reduce((w, x) => (RANK[x.issue.severity] < RANK[w] ? x.issue.severity : w), o.issue.severity);
        const others = list.slice(1).map((x) => x.vp).filter((v, i, a) => a.findIndex((y) => y.id === v.id) === i && v.id !== o.vp.id);
        return {
            title: t.title(o.issue.name),
            path: o.path,
            viewport: o.vp,
            ...(others.length ? { alsoAt: others } : {}),
            ...(alsoOn.length ? { alsoOn } : {}),
            kind: o.issue.kind,
            observed: `${o.issue.detail}${others.length ? ` Also seen at ${others.map((v) => `${v.width}×${v.height}`).join(", ")}.` : ""}${alsoOn.length ? ` The same element shows this on ${alsoOn.length === 1 ? "another page" : `${alsoOn.length} other pages`} too: ${pagesElse.slice(0, 10).join(", ")}${pagesElse.length > 10 ? "…" : ""}.` : ""}`,
            expected: t.expected,
            actual: o.issue.detail,
            steps: o.steps,
            evidence: [...list, ...all.filter((x) => x.path !== o.path)].flatMap((x) => x.evidence).slice(0, 3),
            severity: worst,
            impact: t.impact,
            confidence: o.issue.kind === "script-error" && others.length ? "high" : o.issue.confidence,
            remediation: t.remediation,
            ...(o.issue.selector ? { selector: o.issue.selector } : {}),
        };
    });
    findings.sort((a, b) => RANK[a.severity] - RANK[b.severity] || a.path.localeCompare(b.path) || a.viewport.width - b.viewport.width);
    return findings.map((f, i) => ({ id: `RSP-${String(i + 1).padStart(3, "0")}`, ...f }));
}

async function finish(ctx: EngineContext, deps: ResponsiveDeps, report: ResponsiveReport, occ: Occurrence[]): Promise<ResponsiveReport> {
    report.findings = layoutFindings(occ);
    if (!report.coverageNotes?.length) delete report.coverageNotes;
    await deps.sink.saveTextArtifact(RESPONSIVE_REPORT_KIND, "responsive-1.json", JSON.stringify(report)).catch((e) => ctx.emit({ stage: "validation", kind: "responsive_report_not_saved", level: "warn", message: `The responsive report was not kept: ${firstLine(e)}` }));
    const ran = report.pages.reduce((n, p) => n + p.tested.length, 0);
    const missed = report.pages.reduce((n, p) => n + p.notTested.length, 0);
    ctx.emit({
        stage: "validation",
        kind: "responsive_done",
        level: report.findings.length ? "warn" : "info",
        message: `Layout checks: ${report.pages.filter((p) => p.tested.length).length} page(s) at ${new Set(report.pages.flatMap((p) => p.tested)).size} size(s), ${ran} page-size pair(s) checked${missed ? `, ${missed} could not be checked` : ""}; ${report.findings.length} layout problem(s) found.`,
        data: { findings: report.findings.length, tested: ran, notTested: missed },
    });
    return report;
}
