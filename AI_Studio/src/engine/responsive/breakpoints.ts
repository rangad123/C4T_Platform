/**
 * The application's own layout edges, read from its CSS media queries (RESEARCH.md §3), so the checks look either side of where this app
 * changes layout instead of assuming everyone uses 768 and 1024. Cross-origin sheets the page cannot read are fetched with the page's own
 * request context. Nothing readable: the common framework edges.
 */
import type { Page } from "playwright";

export const FALLBACK_EDGES = [576, 640, 768, 992, 1024, 1200, 1280, 1536];
const MAX_EDGES = 6;

const EDGE_RE = /\((min|max)-width\s*:\s*([\d.]+)(px|em|rem)\)|width\s*(>=|>|<=|<)\s*([\d.]+)(px|em|rem)|([\d.]+)(px|em|rem)\s*(<=|<)\s*width/g;
// In a media query em and rem are the browser's initial 16px, never the page's root size.
const px = (v: string, u: string) => (u === "px" ? Number(v) : Number(v) * 16);

/**
 * Every width at which a new layout starts, one entry per rule that uses it: the first whole pixel width the rule's other side holds.
 * `min-width: X` starts at X (767.5 at 768), `max-width: X` at the first width above X (767 and 767.98 both at 768, not 768.98).
 */
export function edgesOf(mediaTexts: readonly string[]): number[] {
    const from = (x: number) => Math.ceil(x);
    const above = (x: number) => Math.floor(x) + 1;
    const edges: number[] = [];
    for (const t of mediaTexts)
        for (const m of t.matchAll(EDGE_RE)) {
            if (m[1]) edges.push(m[1] === "min" ? from(px(m[2]!, m[3]!)) : above(px(m[2]!, m[3]!)));
            else if (m[4]) edges.push(m[4] === ">" || m[4] === "<=" ? above(px(m[5]!, m[6]!)) : from(px(m[5]!, m[6]!)));
            else edges.push(m[9] === "<" ? above(px(m[7]!, m[8]!)) : from(px(m[7]!, m[8]!)));
        }
    return edges;
}

/** Rounded, kept within 240–2560, clustered within 4px (767.98 and 768 are one edge), the most-used first, at most six, ascending. */
export function rankEdges(raw: readonly number[]): number[] {
    const clusters: number[][] = [];
    for (const e of raw.map(Math.round).filter((e) => e >= 240 && e <= 2560).sort((a, b) => a - b)) {
        const last = clusters[clusters.length - 1];
        if (last && e - last[0]! <= 4) last.push(e);
        else clusters.push([e]);
    }
    // A cluster stands for its most-used width (ties: the smaller).
    const mode = (c: number[]) => [...new Set(c)].sort((a, b) => c.filter((x) => x === b).length - c.filter((x) => x === a).length || a - b)[0]!;
    return clusters
        .sort((a, b) => b.length - a.length || a[0]! - b[0]!)
        .slice(0, MAX_EDGES)
        .map(mode)
        .sort((a, b) => a - b);
}

/** The edges worth probing: those not already within ±8px of a viewport that is checked anyway. */
export const probeEdges = (edges: readonly number[], widths: readonly number[]) => edges.filter((b) => !widths.some((w) => Math.abs(w - b) <= 8 || Math.abs(w - (b - 1)) <= 8));

export async function discoverBreakpoints(page: Page): Promise<{ edges: number[]; source: "css" | "fallback" }> {
    const found = await page
        .evaluate(() => {
            const out: string[] = [];
            const blocked: string[] = [];
            const [walk]: [(rules: CSSRuleList) => void] = [(rules: CSSRuleList) => {
                for (const r of rules as unknown as CSSRule[]) {
                    const anyR = r as CSSRule & { media?: MediaList; cssRules?: CSSRuleList; styleSheet?: CSSStyleSheet };
                    if (anyR.media && anyR.cssRules) out.push(anyR.media.mediaText);
                    if (anyR.styleSheet) {
                        try {
                            walk(anyR.styleSheet.cssRules);
                        } catch {
                            if (anyR.styleSheet.href) blocked.push(anyR.styleSheet.href);
                        }
                    }
                    if (anyR.cssRules && !anyR.media) walk(anyR.cssRules);
                }
            }];
            for (const s of Array.from(document.styleSheets)) {
                if (s.media?.mediaText) out.push(s.media.mediaText);
                try {
                    walk(s.cssRules);
                } catch {
                    if (s.href) blocked.push(s.href);
                }
            }
            document.querySelectorAll("source[media]").forEach((e) => out.push((e as HTMLSourceElement).media));
            return { out, blocked };
        })
        .catch(() => ({ out: [] as string[], blocked: [] as string[] }));
    const texts = [...found.out];
    for (const href of found.blocked.slice(0, 10)) {
        const body = await page.request
            .get(href, { timeout: 5_000 })
            .then((r) => (r.ok() ? r.text() : ""))
            .catch(() => "");
        texts.push(...(body.match(/@media[^{]+/g) ?? []));
    }
    const edges = rankEdges(edgesOf(texts));
    return edges.length ? { edges, source: "css" } : { edges: FALLBACK_EDGES.slice(), source: "fallback" };
}
