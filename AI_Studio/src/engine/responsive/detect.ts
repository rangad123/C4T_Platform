/**
 * DOM detectors (RESEARCH.md §4): measured in the page, judged on usability. A detector reports only a measured effect a visitor meets
 * (content off the screen, a covered or unreachable control, clipped words, a sideways-scrolling page) or a stated threshold. A picture
 * that merely differs is never a defect here.
 */
import type { Page } from "playwright";
import type { ResponsiveKind } from "./types.js";

export interface RawIssue {
    kind: ResponsiveKind;
    selector?: string;
    /** A short human name of the culprit: its text, label or tag. */
    name: string;
    severity: "critical" | "high" | "medium" | "low";
    confidence: "high" | "medium" | "low";
    /** What was measured, in words with the numbers. */
    detail: string;
}

export interface MeasureOptions {
    touch: boolean;
}

/** Runs every static detector once. Persistence (re-measure, keep what stays) is the caller's (measureStable). */
export async function measure(page: Page, opts: MeasureOptions): Promise<RawIssue[]> {
    const issues = await page.evaluate(inPageMeasure, opts);
    const kept: RawIssue[] = [];
    for (const { svg, ...issue } of issues) if (!svg || (await svgStretches(page, svg))) kept.push(issue);
    return kept;
}

/**
 * Whether the browser stretches this SVG file to its box. One with a viewBox keeps its proportions inside the box (letterboxed); one with a
 * size and no viewBox, or with preserveAspectRatio="none", is stretched like a photo. Read from the
 * browser's cache only, so the site gets no request for it: a file that is not there, or is another site's, is not called stretched.
 */
const svgStretches = (page: Page, src: string): Promise<boolean> =>
    page
        .evaluate(async (url) => {
            const svg = new DOMParser().parseFromString(await (await fetch(url, { cache: "only-if-cached", mode: "same-origin" })).text(), "image/svg+xml").documentElement;
            if (/^\s*none/.test(svg.getAttribute("preserveAspectRatio") ?? "")) return true;
            return !svg.hasAttribute("viewBox") && ["width", "height"].every((a) => /^\s*[\d.]+(?!.*%)/.test(svg.getAttribute(a) ?? ""));
        }, src)
        .catch(() => false);

/** Measured twice, 500 ms and two frames apart: only issues present both times are kept (an animation mid-way is not a defect). */
export async function measureStable(page: Page, opts: MeasureOptions): Promise<RawIssue[]> {
    const first = await measure(page, opts);
    if (!first.length) return [];
    await page.waitForTimeout(500);
    await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
    const again = new Set((await measure(page, opts)).map(issueKey));
    return first.filter((i) => again.has(issueKey(i)));
}
export const issueKey = (i: Pick<RawIssue, "kind" | "selector">) => `${i.kind}|${i.selector ?? ""}`;

/**
 * Self-contained: runs in the page (no closures over Node values). Its helpers are written `const [f] = [(…) => …]`, never `const f = …`
 * or `function f`: the platform and the runner load the engine through tsx, which wraps a named helper in a `__name(…)` call the page
 * does not have, and every check then stops with "__name is not defined" (tests/ci/page-scripts-under-tsx.test.ts). Same in inventory below,
 * breakpoints.ts and settle.ts. An issue's `svg` is the file to look into before it stands (svgStretches).
 */
function inPageMeasure(opts: MeasureOptions): Array<RawIssue & { svg?: string }> {
    const issues: Array<RawIssue & { svg?: string }> = [];
    const doc = document.documentElement;
    const cw = doc.clientWidth;
    const vh = window.innerHeight;
    const TOL = 1;
    const [cs] = [(el: Element) => getComputedStyle(el)];
    const clipsX = [doc, document.body].some((e) => /hidden|clip/.test(cs(e).overflowX));
    const all = Array.from(document.body.querySelectorAll("*")).filter((e) => !/^(script|style|noscript|template|br|head|meta|link)$/i.test(e.tagName));
    // Boxes placed wholly off the screen on purpose: a skip link's left:-9999px until it is focused (MM-LIVE B5), a closed off-canvas
    // drawer parked past the right or bottom edge. They and everything in them are hidden, not cut off. An absolute box past the right
    // edge of a page that scrolls sideways is reachable, and stays for detector 1.
    const parked = all.filter((el) => {
        const p = cs(el).position;
        if (p !== "fixed" && p !== "absolute") return false;
        const r = el.getBoundingClientRect();
        if (p === "fixed") return r.right <= 0 || r.bottom <= 0 || r.left >= cw || r.top >= vh;
        return r.right + window.scrollX <= 0 || r.bottom + window.scrollY <= 0 || (clipsX && r.left + window.scrollX >= cw);
    });

    const [visible] = [(el: Element): boolean => {
        if (!(el as HTMLElement).checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true })) return false;
        if (el.closest("[aria-hidden='true'],[inert]")) return false;
        const r = el.getBoundingClientRect();
        if (r.width <= 1 || r.height <= 1) return false; // screen-reader-only
        const s = cs(el);
        if (/inset\(50%\)/.test(s.clipPath) || s.clip === "rect(0px, 0px, 0px, 0px)") return false;
        if (parked.some((p) => p.contains(el))) return false;
        return true;
    }];
    /** A selector that matches `el` alone, so the outline, the picture and the reported selector all point at the culprit. */
    const [selectorOf] = [(el: Element): string => {
        if (el.id && /^[A-Za-z][\w-]*$/.test(el.id)) return `#${el.id}`;
        const tid = el.getAttribute("data-testid");
        if (tid && document.querySelectorAll(`[data-testid="${CSS.escape(tid)}"]`).length === 1) return `[data-testid="${CSS.escape(tid)}"]`;
        const parts: string[] = [];
        let cur: Element | null = el;
        while (cur && cur !== document.body) {
            if (cur.id && /^[A-Za-z][\w-]*$/.test(cur.id)) {
                parts.unshift(`#${cur.id}`);
                return parts.join(" > ");
            }
            const tag = cur.tagName.toLowerCase();
            const sib = cur.parentElement ? Array.from(cur.parentElement.children).filter((c) => c.tagName === cur!.tagName) : [];
            parts.unshift(sib.length > 1 ? `${tag}:nth-of-type(${sib.indexOf(cur) + 1})` : tag);
            cur = cur.parentElement;
            if (document.querySelectorAll(parts.join(" > ")).length === 1) return parts.join(" > ");
        }
        return `body > ${parts.join(" > ")}`;
    }];
    const [nameOf] = [(el: Element): string => {
        const t = (el.getAttribute("aria-label") || (el as HTMLElement).innerText || el.getAttribute("alt") || el.getAttribute("placeholder") || el.getAttribute("name") || "").replace(/\s+/g, " ").trim();
        return t ? `"${t.slice(0, 60)}"` : `a ${el.tagName.toLowerCase()} element`;
    }];
    /** The nearest ancestor below <body> that clips or scrolls sideways: its content is contained, not off the page. */
    const [xContainer] = [(el: Element): Element | null => {
        for (let a = el.parentElement; a && a !== document.body && a !== doc; a = a.parentElement) if (/hidden|clip|auto|scroll/.test(cs(a).overflowX)) return a;
        return null;
    }];
    const [outermost] = [(els: Element[]) => els.filter((e) => !els.some((o) => o !== e && o.contains(e)))];
    const shown = all.filter(visible);
    const [offX] = [(r: DOMRect, tol: number) => r.right > cw + tol || r.left < -tol];
    const [hasText] = [(el: Element) => Array.from(el.childNodes).some((n) => n.nodeType === 3 && (n.textContent ?? "").trim().length > 0)];
    const CONTROL = "a[href],button,input:not([type=hidden]),select,textarea,[role=button],[role=link],[role=tab],[tabindex]:not([tabindex='-1'])";
    const [isControl] = [(el: Element) => el.matches(CONTROL)];
    const [inDialog] = [(el: Element) => Boolean(el.closest("dialog[open],[role=dialog],[aria-modal=true]"))];

    // 1. Page horizontal overflow, confirmed by really scrolling sideways.
    const sx = window.scrollX;
    const sy = window.scrollY;
    let scrolls = false;
    if (doc.scrollWidth > cw + TOL) {
        window.scrollTo(100000, sy);
        // A phone-class browser may shrink a too-wide page instead of scrolling it: wider than the screen and not clipped is overflow too.
        scrolls = window.scrollX > 0 || !clipsX;
        window.scrollTo(sx, sy);
    }
    const sticking = shown.filter((e) => offX(e.getBoundingClientRect(), TOL) && !xContainer(e));
    if (scrolls) {
        const culprits = outermost(sticking);
        const c = culprits[0];
        const by = Math.round(doc.scrollWidth - cw);
        issues.push({ kind: "overflow-x", selector: c ? selectorOf(c) : undefined, name: c ? nameOf(c) : "the page", severity: by >= 20 || cw <= 320 ? "high" : "medium", confidence: "high", detail: `The page is ${doc.scrollWidth}px wide on a ${cw}px screen, so it scrolls ${by}px sideways${culprits.length ? `; wider than the screen: ${culprits.slice(0, 3).map(selectorOf).join(", ")}` : ""}.` });
    } else {
        // 2. Content cut off: the page cannot scroll sideways (html/body clip it), yet text or controls lie past the edge.
        const cut = outermost(sticking.filter((e) => offX(e.getBoundingClientRect(), 4) && (hasText(e) || isControl(e) || e.querySelector(CONTROL)) && !/marquee|ticker/i.test(e.getAttribute("role") ?? "") && !inDialog(e)));
        for (const e of cut.slice(0, 5)) {
            const r = e.getBoundingClientRect();
            issues.push({ kind: "offscreen", selector: selectorOf(e), name: nameOf(e), severity: isControl(e) || e.querySelector(CONTROL) ? "high" : "medium", confidence: "high", detail: `${nameOf(e)} spans ${Math.round(r.left)}px to ${Math.round(r.right)}px on a ${cw}px screen that cannot scroll sideways, so part of it cannot be seen or reached.` });
        }
    }

    // 3. Clipped text: a box that hides part of its own words.
    for (const e of shown) {
        if (!hasText(e) || /^(input|textarea|select|option)$/i.test(e.tagName)) continue;
        const s = cs(e);
        if (s.webkitLineClamp && s.webkitLineClamp !== "none") continue;
        const clipsX = /hidden|clip/.test(s.overflowX) && e.scrollWidth > e.clientWidth + TOL;
        const clipsY = /hidden|clip/.test(s.overflowY) && e.scrollHeight > e.clientHeight + TOL;
        if (!clipsX && !clipsY) continue;
        const full = (e.textContent ?? "").trim();
        if (e.getAttribute("title")?.trim() === full || e.getAttribute("aria-label")?.trim() === full) continue;
        // Cut on purpose behind a "Read more" control (a collapsed description, review or answer): no layout defect.
        if (e.id && document.querySelector(`[aria-controls~="${CSS.escape(e.id)}"][aria-expanded=false]`)) continue;
        const after = e.nextElementSibling;
        // Only a control that opens this text: "Learn more" and "Shop more" links lead to other pages.
        if (after?.matches('button,[role=button],a[href^="#"]') && /^\s*(?:read|show|see|view) (?:more|all)\b|^\s*(?:more|expand)\s*$/i.test(after.textContent ?? "")) continue;
        const ellipsis = s.textOverflow === "ellipsis";
        const important = e.matches("button,a,h1,h2,h3,h4,h5,h6,label,th,[role=button],[role=tab]") || Boolean(e.closest("button,a,label,th,nav"));
        if (ellipsis && !important) continue;
        issues.push({ kind: "clipped-text", selector: selectorOf(e), name: nameOf(e), severity: ellipsis ? "low" : "medium", confidence: ellipsis ? "medium" : "high", detail: `The text of ${nameOf(e)} needs ${clipsX ? `${e.scrollWidth}px` : `${e.scrollHeight}px`} but its box shows ${clipsX ? `${e.clientWidth}px` : `${e.clientHeight}px`}${ellipsis ? ", cut with an ellipsis" : ", and the rest is hidden"}.` });
    }

    // 4. Controls covered by something unrelated (centre point test), scrolling the page a screen at a time.
    const controls = shown.filter((e) => isControl(e) && !(e as HTMLButtonElement).disabled).slice(0, 400);
    const [fixedish] = [(el: Element | null) => {
        for (let a = el; a && a !== doc; a = a.parentElement) if (/fixed|sticky/.test(cs(a).position)) return true;
        return false;
    }];
    const covered = new Map<Element, Element>();
    const maxScroll = Math.max(0, doc.scrollHeight - vh);
    for (let step = 0, y = 0; step < 6; step++, y += vh) {
        window.scrollTo(sx, Math.min(y, maxScroll));
        for (const e of controls) {
            if (covered.has(e)) continue;
            const r = e.getBoundingClientRect();
            const x = r.left + r.width / 2;
            const yy = r.top + r.height / 2;
            if (x < 0 || x >= cw || yy < 0 || yy >= vh) continue;
            const hit = document.elementFromPoint(x, yy);
            if (!hit || hit === e || e.contains(hit) || hit.contains(e)) continue;
            if (cs(hit).pointerEvents === "none" || fixedish(hit)) continue; // a sticky header over scrolled content is detector 5's
            if ((e as HTMLElement & { labels?: NodeListOf<HTMLLabelElement> }).labels && Array.from(((e as HTMLInputElement).labels ?? [])).some((l) => l.contains(hit))) continue;
            covered.set(e, hit);
        }
        if (y >= maxScroll) break;
    }
    window.scrollTo(sx, sy);
    for (const [e, hit] of [...covered].slice(0, 8)) {
        const form = e.matches("input,select,textarea");
        issues.push({ kind: form ? "form-unusable" : "overlap", selector: selectorOf(e), name: nameOf(e), severity: "high", confidence: "high", detail: `${nameOf(e)} is covered by ${nameOf(hit)} (${selectorOf(hit)}): a tap on its centre lands on the other element.` });
    }

    // 5. Fixed or sticky boxes taking a large share of the screen (at the top, and once scrolled, where sticky ones stick).
    const [coverShare] = [(scrolled: boolean): { share: number; els: Element[] } => {
        const spans: Array<[number, number]> = [];
        const els: Element[] = [];
        for (const e of outermost(shown.filter((x) => { const p = cs(x).position; return p === "fixed" || (scrolled && p === "sticky"); }))) {
            if (e.matches("dialog,[role=dialog],[aria-modal=true],[role=menu],[popover]")) continue;
            const r = e.getBoundingClientRect();
            const top = Math.max(0, r.top);
            const bottom = Math.min(vh, r.bottom);
            // A narrow box (a side navigation, a share bar) leaves the content beside it in view: only bars across most of the width count.
            if (bottom - top < 4 || Math.min(cw, r.right) - Math.max(0, r.left) < cw * 0.5) continue;
            if (cs(e).position === "sticky" && r.top > parseFloat(cs(e).top || "0") + 2) continue; // not stuck yet
            spans.push([top, bottom]);
            els.push(e);
        }
        spans.sort((a, b) => a[0] - b[0]);
        let px = 0;
        let end = -1;
        for (const [a, b] of spans) {
            if (b <= end) continue;
            px += b - Math.max(a, end);
            end = b;
        }
        return { share: px / vh, els };
    }];
    const atTop = coverShare(false);
    let worst = atTop;
    if (maxScroll > 0) {
        window.scrollTo(sx, Math.min(vh, maxScroll));
        const down = coverShare(true);
        if (down.share > worst.share) worst = down;
        window.scrollTo(sx, sy);
    }
    const limit = opts.touch ? 0.3 : 0.4;
    // A modal dialog on the screen covers the page on purpose (its backdrop): the dialog itself is judged by detector 12, not reported here too.
    const modalShown = shown.some((x) => x.matches("dialog:modal,[aria-modal=true]"));
    if (worst.share > limit && worst.els.length && !modalShown) {
        const e = worst.els[0]!;
        const consent = /cookie|consent|gdpr/i.test(`${e.id} ${e.className} ${(e as HTMLElement).innerText?.slice(0, 200)}`);
        const dismissible = consent && e.querySelector("button,[role=button],a[href]");
        if (!(consent && dismissible)) issues.push({ kind: "fixed-covers", selector: selectorOf(e), name: nameOf(e), severity: consent ? "high" : worst.share > 0.5 ? "high" : "medium", confidence: "medium", detail: `Boxes that stay on screen (${worst.els.slice(0, 3).map(selectorOf).join(", ")}) cover ${Math.round(worst.share * 100)}% of the ${vh}px-high screen${consent ? ", and the consent banner has no button to close it" : ""}.` });
    }

    // 6. Media wider than its box or the screen, and images drawn out of proportion.
    for (const e of shown.filter((x) => x.matches("img,video,iframe,canvas,svg,embed"))) {
        if (e.closest("svg") !== e && e.tagName.toLowerCase() !== "svg" && e.closest("svg")) continue;
        const r = e.getBoundingClientRect();
        if (r.width < 24 || r.height < 24) continue;
        const parent = e.parentElement;
        const ps = parent ? cs(parent) : null;
        const inner = parent && ps ? parent.clientWidth - parseFloat(ps.paddingLeft) - parseFloat(ps.paddingRight) : cw;
        const contained = xContainer(e);
        if (!contained && (r.right > cw + TOL || (parent && ps && ps.overflowX === "visible" && r.width > inner + TOL && r.right > parent.getBoundingClientRect().right + TOL))) {
            issues.push({ kind: "media-overflow", selector: selectorOf(e), name: nameOf(e), severity: r.right > cw + TOL ? "high" : "medium", confidence: "high", detail: `${nameOf(e)} is ${Math.round(r.width)}px wide; its container has ${Math.round(inner)}px and the screen ${cw}px.` });
            continue;
        }
        if (e instanceof HTMLImageElement && e.complete && e.naturalWidth > 0 && e.naturalHeight > 0) {
            const src = e.currentSrc || e.src;
            const vector = /^data:image\/svg|\.svg(?:[?#]|$)/i.test(src);
            const fit = cs(e).objectFit;
            if (fit === "fill") {
                const natural = e.naturalWidth / e.naturalHeight;
                const err = Math.abs(r.width / r.height - natural) / natural;
                if (err > 0.05) issues.push({ kind: "image-scaling", selector: selectorOf(e), name: nameOf(e), severity: "medium", confidence: "high", detail: `${nameOf(e)} is drawn ${Math.round(r.width)}×${Math.round(r.height)}, ${Math.round(err * 100)}% off its own ${e.naturalWidth}×${e.naturalHeight} shape, so it looks stretched or squashed.`, ...(vector ? { svg: src } : {}) });
                // A vector image is drawn sharp at any size.
                // With srcset or <picture> the browser picked the file for this screen and reports its width per CSS pixel, not per device pixel.
                else if (!vector && !e.srcset && !e.closest("picture") && r.width * devicePixelRatio > e.naturalWidth * 1.5 && r.width >= 200) issues.push({ kind: "image-scaling", selector: selectorOf(e), name: nameOf(e), severity: "low", confidence: "medium", detail: `${nameOf(e)} is ${e.naturalWidth}px wide but shown at ${Math.round(r.width * devicePixelRatio)} device pixels, so it looks blurred.` });
            }
        }
    }

    // 7. Tap targets under 24×24 with a neighbour too close (WCAG 2.5.8), touch screens only; inline links in text are exempt. A 24px circle
    // on the small target must touch no other target, nor the circle of another small one (a "Clear" button inside a search field fails).
    if (opts.touch) {
        const small: Element[] = [];
        const targets = controls.filter((e) => !(e.tagName === "A" && e.parentElement && hasText(e.parentElement)));
        const centres = targets.map((e) => { const r = e.getBoundingClientRect(); return { e, r, x: r.left + r.width / 2, y: r.top + r.height / 2, under: r.width < 24 || r.height < 24 }; });
        for (const t of centres) {
            if (!t.under) continue;
            const [near] = [(o: (typeof centres)[number]) => Math.hypot(Math.max(o.r.left - t.x, 0, t.x - o.r.right), Math.max(o.r.top - t.y, 0, t.y - o.r.bottom)) < 12 || (o.under && Math.hypot(o.x - t.x, o.y - t.y) < 24)];
            if (centres.some((o) => o !== t && !o.e.contains(t.e) && !t.e.contains(o.e) && near(o))) small.push(t.e);
        }
        if (small.length) {
            const e = small[0]!;
            const r = e.getBoundingClientRect();
            issues.push({ kind: "tap-target", selector: selectorOf(e), name: nameOf(e), severity: "medium", confidence: "medium", detail: `${small.length} control(s) are smaller than 24×24px and closer than 24px to another, for example ${nameOf(e)} at ${Math.round(r.width)}×${Math.round(r.height)}px.` });
        }
    }

    // 8 and 9. Phone and tablet only: the meta viewport (missing or not device-width: the page renders about 980px wide and shrunk;
    // zoom locked: people cannot enlarge it), and, with a valid one, text mostly under 12px (Lighthouse: at least 60% must be legible).
    if (opts.touch) {
        const metas = Array.from(document.querySelectorAll("meta[name=viewport]"));
        const content = (metas[metas.length - 1]?.getAttribute("content") ?? "").toLowerCase().replace(/\s+/g, "");
        const [prop] = [(k: string) => new RegExp(`(?:^|[,;])${k}=([^,;]*)`).exec(content)?.[1]];
        const width = prop("width");
        const maxScale = Number(prop("maximum-scale") ?? "NaN");
        const scalable = prop("user-scalable");
        const broken = !metas.length ? "the page has no meta viewport tag" : width !== undefined && width !== "device-width" ? `its meta viewport sets width=${width} instead of device-width` : width === undefined && prop("initial-scale") === undefined ? "its meta viewport sets neither width=device-width nor initial-scale" : "";
        const noZoom = scalable === "no" || scalable === "0" ? "user-scalable=no" : maxScale < 2 ? `maximum-scale=${maxScale}` : "";
        if (broken) issues.push({ kind: "meta-viewport", name: "the meta viewport", severity: "high", confidence: "high", detail: `On a ${cw}px phone or tablet screen ${broken}, so the browser lays the page out ${window.innerWidth}px wide and shrinks it to fit.` });
        else if (noZoom) issues.push({ kind: "meta-viewport", name: "the meta viewport", severity: "medium", confidence: "high", detail: `The meta viewport says ${noZoom}, so people cannot zoom in to read.` });
        else {
            let all = 0;
            let small = 0;
            for (const e of shown) {
                if (!hasText(e)) continue;
                const n = Array.from(e.childNodes).reduce((s, c) => s + (c.nodeType === 3 ? (c.textContent ?? "").trim().length : 0), 0);
                all += n;
                if (parseFloat(cs(e).fontSize) < 12) small += n;
            }
            if (all >= 50 && small / all > 0.4) issues.push({ kind: "small-text", name: "the page text", severity: "medium", confidence: "high", detail: `${Math.round((small / all) * 100)}% of the visible text is smaller than 12px on this ${cw}px screen; at least 60% should be 12px or larger to be legible.` });
        }
    }

    // 12. A dialog on the screen, one the agent opened or one already open when the page loads: taller than the screen without its own
    // scrolling, or its buttons out of reach.
    {
        for (const d of shown.filter((x) => x.matches("dialog[open],[role=dialog],[aria-modal=true]"))) {
            const r = d.getBoundingClientRect();
            const [scrollsInside] = [(el: Element | null): boolean => {
                for (let a = el; a && a !== doc; a = a.parentElement) {
                    if (/auto|scroll/.test(cs(a).overflowY) && a.scrollHeight > a.clientHeight + TOL) return true;
                    if (a === d) break;
                }
                return false;
            }];
            const pageScrolls = cs(d).position !== "fixed" && !d.closest("[style*='fixed']") && doc.scrollHeight > vh;
            const buttons = Array.from(d.querySelectorAll("button,[role=button],a[href],input[type=submit]")).filter(visible);
            const unreachable = buttons.filter((b) => { const br = b.getBoundingClientRect(); return (br.bottom > vh + TOL || br.top < -TOL || br.right > cw + TOL || br.left < -TOL) && !scrollsInside(b) && !pageScrolls; });
            if (unreachable.length) issues.push({ kind: "modal-overflow", selector: selectorOf(d), name: nameOf(unreachable[0]!), severity: "high", confidence: "high", detail: `The dialog is ${Math.round(r.width)}×${Math.round(r.height)}px on a ${cw}×${vh}px screen and does not scroll, so ${unreachable.slice(0, 3).map(nameOf).join(", ")} cannot be reached.` });
            else if ((r.height > vh + TOL || r.width > cw + TOL) && !scrollsInside(d.firstElementChild ?? d) && !/auto|scroll/.test(cs(d).overflowY) && !pageScrolls) issues.push({ kind: "modal-overflow", selector: selectorOf(d), name: "the dialog", severity: "medium", confidence: "high", detail: `The dialog is ${Math.round(r.width)}×${Math.round(r.height)}px on a ${cw}×${vh}px screen and does not scroll, so part of it is cut off.` });
        }
    }

    // 14. Form fields out of the screen sideways, or squeezed narrow while their container has room.
    // Narrow is judged on fields people type into, and not when the longest value the field takes fits (a one-digit code box, a
    // two-digit quantity): a slider, a colour picker or a short select has no typed text to read.
    const [fitsItsValue] = [(e: Element, r: DOMRect): boolean => {
        const f = e as HTMLInputElement;
        const chars = f.maxLength > 0 ? f.maxLength : f.type === "number" && f.max !== "" && Number.isFinite(Number(f.max)) ? String(Math.trunc(Math.abs(Number(f.max)))).length : 0;
        if (!chars) return false;
        const s = cs(e);
        const room = r.width - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight) - parseFloat(s.borderLeftWidth) - parseFloat(s.borderRightWidth);
        return chars * parseFloat(s.fontSize) * 0.6 <= room;
    }];
    const TYPED = "textarea,input:not([type]),input[type=text],input[type=search],input[type=email],input[type=url],input[type=tel],input[type=password],input[type=number]";
    for (const e of shown.filter((x) => x.matches("input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=submit]):not([type=button]),select,textarea"))) {
        const r = e.getBoundingClientRect();
        if (offX(r, TOL) && !xContainer(e) && !scrolls) issues.push({ kind: "form-unusable", selector: selectorOf(e), name: nameOf(e), severity: "high", confidence: "high", detail: `The field ${nameOf(e)} spans ${Math.round(r.left)}px to ${Math.round(r.right)}px on a ${cw}px screen, so part of it cannot be seen or tapped.` });
        else if (r.width < 120 && (e.parentElement?.clientWidth ?? 0) >= 200 && cw <= 480 && e.matches(TYPED) && !fitsItsValue(e, r)) issues.push({ kind: "form-unusable", selector: selectorOf(e), name: nameOf(e), severity: "low", confidence: "medium", detail: `The field ${nameOf(e)} is only ${Math.round(r.width)}px wide although its container has ${e.parentElement!.clientWidth}px, so typed text is hard to read.` });
    }

    // 15. Tables wider than their container, with nothing that lets them scroll sideways.
    for (const t of shown.filter((x) => x.tagName === "TABLE")) {
        const r = t.getBoundingClientRect();
        const box = t.parentElement?.getBoundingClientRect();
        const scroller = (() => { for (let a = t.parentElement; a && a !== doc; a = a.parentElement) if (/auto|scroll/.test(cs(a).overflowX)) return a; return null; })();
        if (scroller || !box) continue;
        if (r.width > Math.min(box.width, cw) + TOL) issues.push({ kind: "table-breaks", selector: selectorOf(t), name: nameOf(t.querySelector("caption,th") ?? t), severity: "medium", confidence: "high", detail: `The table is ${Math.round(r.width)}px wide in a ${Math.round(Math.min(box.width, cw))}px space and nothing around it scrolls sideways, so columns run off the screen.` });
    }
    return issues;
}

/** What a visitor can find on the page at this size: navigation links and the headings and fields that matter (detectors 10 and 11). */
export interface Inventory {
    /** Navigation hrefs visible and inside the screen. */
    navLinks: string[];
    /** Visible h1–h3 texts and named form fields. */
    keyContent: string[];
    /** A visible menu toggle: its selector. */
    toggle?: string;
    /** Set when the words and class of the button a menu check would press do not say menu: it may open something else (a question list, the cart). */
    toggleUnsure?: true;
}

/** Only controls that open or switch something are pressed (interactions.ts). */
export const SAFE = ":not([type=submit]):not([disabled]):not([aria-disabled=true])";
/** The button pressed when the menu toggle has no id or label to select it by ("__first-toggle__"): the first match. */
export const FIRST_TOGGLE = `header button${SAFE}, nav button${SAFE}, button[aria-expanded]${SAFE}`;

export async function inventory(page: Page): Promise<Inventory> {
    return page.evaluate((firstToggle) => {
        const cw = document.documentElement.clientWidth;
        const [vis] = [(el: Element) => {
            if (!(el as HTMLElement).checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) || el.closest("[aria-hidden='true'],[inert]")) return false;
            const r = el.getBoundingClientRect();
            return r.width > 1 && r.height > 1;
        }];
        const [inScreen] = [(el: Element) => { const r = el.getBoundingClientRect(); return r.left >= -1 && r.right <= cw + 1; }];
        const navLinks = [...new Set(Array.from(document.querySelectorAll("nav a[href],[role=navigation] a[href],header a[href]")).filter((a) => vis(a) && inScreen(a)).map((a) => new URL((a as HTMLAnchorElement).href, location.href).pathname))];
        const keyContent = [
            ...Array.from(document.querySelectorAll("h1,h2,h3")).filter(vis).map((h) => `heading:${(h.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 80)}`),
            ...Array.from(document.querySelectorAll("input[name]:not([type=hidden]),select[name],textarea[name]")).filter(vis).map((f) => `field:${f.getAttribute("name")}`),
        ].filter((k) => !k.endsWith(":"));
        const toggles = Array.from(document.querySelectorAll("button,[role=button],a[aria-controls],a[aria-expanded]")).filter((b) => vis(b) && !b.closest("form") && b.getAttribute("aria-haspopup") !== "dialog");
        // One whose words or class say menu comes first: a cart or search button that also opens something (aria-expanded) is not the menu.
        const [says] = [(b: Element) => /menu|navigation|\bnav\b|burger/i.test(`${b.getAttribute("aria-label") ?? ""} ${(b as HTMLElement).innerText ?? ""} ${typeof b.className === "string" ? b.className : ""}`)];
        const toggle = toggles.find(says) ?? toggles.find((b) => b.hasAttribute("aria-expanded") || b.hasAttribute("aria-controls"));
        // Escaped: React's useId ids (":r1:") are not valid in a bare #id selector.
        const [sel] = [(el: Element) => (el.id ? `#${CSS.escape(el.id)}` : el.getAttribute("aria-label") ? `${el.tagName.toLowerCase()}[aria-label="${CSS.escape(el.getAttribute("aria-label")!)}"]` : null)];
        const pressed = toggle && !sel(toggle) ? document.querySelector(firstToggle) : toggle;
        return { navLinks, keyContent: [...new Set(keyContent)], ...(toggle ? { toggle: sel(toggle) ?? "__first-toggle__" } : {}), ...(pressed && !says(pressed) ? { toggleUnsure: true as const } : {}) };
    }, FIRST_TOGGLE);
}

/** Whether a key-content item that is not visible sits behind a closed control on purpose (details, tab panel, collapsed region). */
export async function hiddenOnPurpose(page: Page, key: string): Promise<boolean> {
    return page.evaluate((k) => {
        const [type, value] = [k.slice(0, k.indexOf(":")), k.slice(k.indexOf(":") + 1)];
        const els = type === "heading" ? Array.from(document.querySelectorAll("h1,h2,h3")).filter((h) => (h.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 80) === value) : Array.from(document.querySelectorAll(`[name="${CSS.escape(value)}"]`));
        if (!els.length) return false; // gone from the page altogether at this size
        return els.some((el) => {
            if (el.closest("details:not([open]),[role=tabpanel],nav,[role=navigation],[role=menu],dialog,[role=dialog],[aria-modal=true],[popover]")) return true;
            for (let a: Element | null = el; a; a = a.parentElement) if (a.id && document.querySelector(`[aria-controls~="${CSS.escape(a.id)}"][aria-expanded=false]`)) return true;
            return false;
        });
    }, key);
}
