/**
 * Getting a page to a stable state before it is measured or pictured (RESEARCH.md §5, the Argos wait list): load, a capped network-idle
 * wait, lazy content scrolled in, fonts and images done, no busy region or spinner, SMIL and video paused, carets hidden. A page that does
 * not settle in time is measured anyway, never failed.
 */
import type { Page, Response } from "playwright";

/** Injected before measuring and shooting: no caret blink, no transitions or animations mid-way. */
const FREEZE_CSS = "*,*::before,*::after{caret-color:transparent!important;transition:none!important;animation-duration:0s!important;animation-delay:0s!important}";

/**
 * Before an accessibility audit or an AI screen picture: scroll through the page so scroll-revealed and lazy content shows, back to the
 * top, then freeze transitions and animations, so text is judged as it ends up, not mid-fade. Plain JavaScript: generated scripts carry
 * this exact text (keep it free of backticks), and settleForCheck compiles it for the engine.
 */
export const SETTLE_HELPER_SOURCE = String.raw`async function settleForCheck(page) {
    await page.evaluate(async (css) => {
        for (let i = 0, y = 0; i < 20 && y < Math.min(document.documentElement.scrollHeight, 15000); i++, y += window.innerHeight) {
            window.scrollTo(0, y);
            await new Promise((r) => setTimeout(r, 100));
        }
        window.scrollTo(0, 0);
        if (!document.getElementById("aitp-rsp-freeze")) {
            const s = document.createElement("style");
            s.id = "aitp-rsp-freeze";
            s.textContent = css;
            document.head.appendChild(s);
        }
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    }, ${JSON.stringify(FREEZE_CSS)}).catch(() => undefined);
}
`;
let settle: ((page: Page) => Promise<void>) | undefined;
export function settleForCheck(page: Page): Promise<void> {
    settle ??= new Function(`${SETTLE_HELPER_SOURCE}\nreturn settleForCheck;`)() as (page: Page) => Promise<void>;
    return settle(page);
}

export async function openSettled(page: Page, url: string): Promise<Response | null> {
    const response = await page.goto(url, { waitUntil: "load", timeout: 30_000 });
    await page.waitForLoadState("networkidle", { timeout: 3_000 }).catch(() => undefined); // long-polling apps never go idle
    await stabilise(page);
    return response;
}

/** After load or a viewport change: lazy content, readiness, freeze. */
export async function stabilise(page: Page): Promise<boolean> {
    await page
        .evaluate(async () => {
            const step = window.innerHeight;
            for (let i = 0, y = 0; i < 20 && y < Math.min(document.documentElement.scrollHeight, 15_000); i++, y += step) {
                window.scrollTo(0, y);
                await new Promise((r) => setTimeout(r, 100));
            }
            window.scrollTo(0, 0);
            for (const img of Array.from(document.querySelectorAll("img"))) {
                if (img.loading === "lazy") img.loading = "eager";
                img.decoding = "sync";
            }
        })
        .catch(() => undefined);
    const ready = await page
        .waitForFunction(
            async () => {
                await document.fonts?.ready;
                if (document.fonts && document.fonts.status !== "loaded") return false;
                if (!Array.from(document.images).every((i) => i.complete)) return false; // complete, not loaded: a broken image must not block
                const [shown] = [(el: Element) => (el as HTMLElement).checkVisibility?.() && el.getBoundingClientRect().width > 16];
                if (Array.from(document.querySelectorAll("[aria-busy=true],[role=progressbar]")).some(shown)) return false;
                return !Array.from(document.querySelectorAll("[class*=spinner],[class*=skeleton],[class*=loading]")).some(shown);
            },
            undefined,
            { timeout: 10_000, polling: 200 },
        )
        .then(() => true)
        .catch(() => false);
    await page
        .evaluate((css) => {
            for (const svg of Array.from(document.querySelectorAll("svg"))) {
                if (svg.querySelector("[repeatCount=indefinite]")) {
                    svg.pauseAnimations();
                    svg.setCurrentTime(0);
                }
            }
            for (const v of Array.from(document.querySelectorAll("video"))) {
                v.pause();
                v.currentTime = 0;
            }
            if (!document.getElementById("aitp-rsp-freeze")) {
                const s = document.createElement("style");
                s.id = "aitp-rsp-freeze";
                s.textContent = css;
                document.head.appendChild(s);
            }
        }, FREEZE_CSS)
        .catch(() => undefined);
    await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))).catch(() => undefined);
    return ready;
}

/** Outline the culprit (RESEARCH §5.8) while `take` runs, then put it back. */
export async function withOutline<T>(page: Page, selector: string | undefined, take: () => Promise<T>): Promise<T> {
    const marked = selector
        ? await page
              .evaluate((sel) => {
                  const el = document.querySelector(sel) as HTMLElement | null;
                  if (!el) return false;
                  el.dataset.aitpRspOutline = el.style.outline || "-";
                  el.style.outline = "3px solid #e11d48";
                  el.style.outlineOffset = "2px";
                  el.scrollIntoView({ block: "center", inline: "nearest" });
                  return true;
              }, selector)
              .catch(() => false)
        : false;
    try {
        return await take();
    } finally {
        if (marked)
            await page
                .evaluate((sel) => {
                    const el = document.querySelector(sel) as HTMLElement | null;
                    if (!el) return;
                    el.style.outline = el.dataset.aitpRspOutline === "-" ? "" : (el.dataset.aitpRspOutline ?? "");
                    el.style.outlineOffset = "";
                    delete el.dataset.aitpRspOutline;
                    window.scrollTo(0, 0);
                }, selector!)
                .catch(() => undefined);
    }
}
