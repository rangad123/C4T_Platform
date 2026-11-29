/**
 * Getting a page to a stable state before it is measured or pictured (RESEARCH.md §5, the Argos wait list): load, a capped network-idle
 * wait, lazy content scrolled in, fonts and images done, no busy region or spinner, SMIL and video paused, carets hidden. A page that does
 * not settle in time is measured anyway with a note, never failed.
 */
import type { Page, Response } from "playwright";

/** Injected before measuring and shooting: no caret blink, no transitions or animations mid-way. */
const FREEZE_CSS = "*,*::before,*::after{caret-color:transparent!important;transition:none!important;animation-duration:0s!important;animation-delay:0s!important}";

export interface Settled {
    response: Response | null;
    /** False: the readiness wait timed out; the page was still measured. */
    settled: boolean;
}

export async function openSettled(page: Page, url: string, timeoutMs = 30_000): Promise<Settled> {
    const response = await page.goto(url, { waitUntil: "load", timeout: timeoutMs });
    await page.waitForLoadState("networkidle", { timeout: 3_000 }).catch(() => undefined); // long-polling apps never go idle
    return { response, settled: await stabilise(page) };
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
