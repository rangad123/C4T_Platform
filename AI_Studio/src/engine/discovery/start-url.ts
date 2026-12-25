/**
 * The address an exploration starts from, when the application itself moves visitors elsewhere on the same site.
 *
 * Pages are kept by origin: the crawl follows only links on the start address's origin, and the per-page checks (health, visual,
 * accessibility) take only pages on it. An address set as http:// on a site that redirects to https:// therefore found one or two pages
 * and created no test script at all (sheet rows 34-35: "No tests could be generated for this application"). Only a move on the same
 * host is followed: http to https, or "www." added or dropped. A redirect to any other host (a sign-in service, another site) is not.
 */
import type { Browser } from "playwright";
import { BrowserSession } from "./browser.js";

const bare = (hostname: string) => hostname.toLowerCase().replace(/^www\./, "");

/** The start address on the origin the application landed on, when that is the same site; undefined when nothing moved or it left the site. */
export function sameSiteLanding(asked: string, landed: string): string | undefined {
    let a: URL, l: URL;
    try {
        a = new URL(asked);
        l = new URL(landed);
    } catch {
        return undefined;
    }
    if (l.origin === a.origin || (l.protocol !== "http:" && l.protocol !== "https:")) return undefined;
    if (bare(l.hostname) !== bare(a.hostname)) return undefined;
    // An https site moving visitors back to http is not followed: the address set stays.
    if (a.protocol === "https:" && l.protocol === "http:") return undefined;
    // The hash route too: on a hash-routed app it is the page asked for (/#/dashboard).
    return `${l.origin}${a.pathname}${a.search}${a.hash}`;
}

/** Opens `url` once, with the exploration's own guards, and gives the same-site address it lands on; never throws. */
export async function followSameSiteRedirect(browser: Browser, url: string): Promise<string | undefined> {
    let session: BrowserSession | undefined;
    try {
        const u = new URL(url);
        const other = `${u.hostname.startsWith("www.") ? u.hostname.slice(4) : `www.${u.hostname}`}${u.port ? `:${u.port}` : ""}`;
        session = await BrowserSession.launch(browser, { startUrl: url, allowedHosts: [other] });
        await session.page.goto(url, { waitUntil: "commit", timeout: 20_000 });
        return sameSiteLanding(url, session.page.url());
    } catch {
        return undefined;
    } finally {
        await session?.close().catch(() => undefined);
    }
}
