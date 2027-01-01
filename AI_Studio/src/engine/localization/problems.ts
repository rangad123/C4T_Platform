/**
 * From the engine's findings to the problems a person looks at. The engine writes one finding per element, page and language, so one
 * narrow button is a finding in every language on every page. Shared by the run (what it keeps and counts, index.ts) and its Outcome
 * (agent-outcomes/localization.ts), so an older run's report reads the same way.
 */
export interface Found {
    detector: string;
    category: string;
    subcategory?: string;
    element?: string | null;
    locale: string;
    page?: string | null;
    description: string;
    actual: string;
}

/** The layout findings that quote the text that does not fit: what each is called, and what it means to a reader of the page. */
const LAYOUT: Record<string, { title: string; what: string }> = {
    "text-clipped": { title: "Text is cut off", what: "The box is too small for its text, so part of it cannot be read and nothing says so." },
    "clipped-by-ancestor": { title: "Text is cut off", what: "The box is too small for its text, so part of it cannot be read and nothing says so." },
    "ellipsis-truncation": { title: "Text is cut short", what: "The box is too narrow for its text, so the end is replaced with “…”." },
    "line-clamp-truncation": { title: "Text is cut short", what: "The text has more lines than its box shows, so the end is replaced with “…”." },
    "text-overflow": { title: "Text spills out of its box", what: "The text is larger than its box, so it can run over what is next to it." },
    "predicted-clipping": { title: "No room for longer text", what: "It fits today. With text 40% longer, as translations often are, it would be cut off or spill out." },
    "predicted-overflow": { title: "No room for longer text", what: "It fits today. With text 40% longer, as translations often are, it would be cut off or spill out." },
};

/** Text whose lines stand a few pixels above or below a box that hides nothing: most often only a tight line height. */
const OVERHANG = { title: "Text is a few pixels taller than its box", what: "Most often only the line height: every letter can still be read. Look for a last line that touches what is below it." };
const OVERHANG_PX = 12;
const OVERHANG_SHARE = 0.25;

/** The sizes the engine writes in its sentence, which every saved report has (checks/src/overflow.ts); undefined when it has none. */
function sizeOf(actual: string): { scrollWidth: number; width: number; scrollHeight: number; height: number } | undefined {
    const n = /scrollWidth (\d+) vs clientWidth (\d+), scrollHeight (\d+) vs clientHeight (\d+)/.exec(actual)?.slice(1).map(Number);
    return n && { scrollWidth: n[0]!, width: n[1]!, scrollHeight: n[2]!, height: n[3]! };
}

function isOverhang(f: Pick<Found, "subcategory" | "actual">): boolean {
    const s = f.subcategory === "text-overflow" ? sizeOf(f.actual) : undefined;
    return !!s && s.scrollWidth <= s.width + 1 && s.scrollHeight - s.height <= Math.min(OVERHANG_PX, s.height * OVERHANG_SHARE);
}

/** The layout words of a finding and the text it quotes (the engine's descriptions: checks/src/overflow.ts, expansion.ts); undefined for any other finding. */
export function layoutOf(f: Pick<Found, "subcategory" | "description" | "actual">): { title: string; what: string; text: string } | undefined {
    const words = isOverhang(f) ? OVERHANG : f.subcategory !== undefined && Object.hasOwn(LAYOUT, f.subcategory) ? LAYOUT[f.subcategory] : undefined;
    const text = (/^With text \d+% longer, "(.*?)" would /s.exec(f.description) ?? /\. "(.*)"$/s.exec(f.description))?.[1];
    return words && text !== undefined ? { ...words, text } : undefined;
}

/** A reader most likely sees nothing wrong today: a small overhang, or text that would only not fit if it were longer. Kept, but not counted. */
export const isQuiet = (f: Pick<Found, "subcategory" | "actual">): boolean => (f.subcategory ?? "").startsWith("predicted-") || isOverhang(f);

/**
 * Text cut off by a box that hides it on purpose: one pixel wide or tall (a "Skip to content" link kept for screen readers), or closed to
 * no height. A box squeezed to no width is kept: a longer neighbour can do that to a label.
 */
export function isHidden(f: Pick<Found, "subcategory" | "actual">): boolean {
    const hides = (width: number, height: number) => width === 1 || height <= 1;
    if (f.subcategory === "clipped-by-ancestor") {
        const box = /clip box (-?\d+)\.\.(-?\d+) x (-?\d+)\.\.(-?\d+)/.exec(f.actual)?.slice(1).map(Number);
        return !!box && hides(box[1]! - box[0]!, box[3]! - box[2]!);
    }
    const s = f.subcategory === "text-clipped" ? sizeOf(f.actual) : undefined;
    return !!s && hides(s.width, s.height);
}

/** An element without its place among its siblings: the third and the fourth link of one list are the same kind of element. */
const kindOfElement = (element: string) => element.replace(/:nth-[a-z-]+\([^)]*\)/g, "");
/** An address without its language (/de/about, /about?lang=de), so that a page is the same page in each. */
const pageKey = (f: Found) => {
    const tag = f.locale.replace(/[^\w-]/g, "");
    return (f.page ?? "").replace(new RegExp(`/${tag}(?=[/?#]|$)|(?<==)${tag}(?=[&#]|$)`, "i"), "").replace(/\/+(?=$|[?#])/, "");
};

export interface Problem<T> {
    /** Its findings, in the order given. */
    members: T[];
    /** The source language shows it too: the translation did not cause it. */
    sourceToo: boolean;
    /** A reader most likely sees nothing wrong today (isQuiet). */
    quiet: boolean;
}

/**
 * The problems behind `found`, in the order of each one's first finding. Two findings are one problem when one check says the same about
 * the same element or, for text that does not fit, about the same text or the same kind of element (on one page, unless its selector
 * names it by a class, an id or an attribute). One the source language shows too is never joined with one only a translation shows, so it
 * cannot hide it.
 */
export function problemsOf<T extends Found>(found: readonly T[], baseline: string | null): Problem<T>[] {
    const key = (...parts: unknown[]) => JSON.stringify(parts);
    const check = (f: T) => f.detector.split("@")[0];
    const wordsKey = (f: T) => ((l) => (l ? key(check(f), l.title, "text", l.text) : key(check(f), f.category, f.element ?? null, f.description)))(layoutOf(f));
    // What the source language shows too: the same words anywhere, or the same element on the same page.
    const inSource = (f: T) => [wordsKey(f), ...(f.element ? [key(check(f), f.element, pageKey(f))] : [])];
    const source = new Set(found.filter((f) => f.locale === baseline).flatMap(inSource));

    const sourceToo = found.map((f) => inSource(f).some((k) => source.has(k)));
    const parent = found.map((_, i) => i);
    const root = (i: number): number => {
        while (parent[i] !== i) i = parent[i] = parent[parent[i]!]!;
        return i;
    };
    const first = new Map<string, number>();
    found.forEach((f, i) => {
        const quiet = isQuiet(f);
        const keys = [wordsKey(f)];
        const l = layoutOf(f);
        if (l && f.element) {
            const kind = kindOfElement(f.element);
            keys.push(key(check(f), l.title, "element", kind, quiet || /[.#[]/.test(kind) ? "" : pageKey(f)));
        }
        for (const k of keys.map((x) => `${quiet || sourceToo[i]}${x}`)) {
            const a = root(first.get(k) ?? i);
            const b = root(i);
            parent[Math.max(a, b)] = Math.min(a, b);
            first.set(k, Math.min(a, b));
        }
    });
    const problems = new Map<number, Problem<T>>();
    found.forEach((f, i) => {
        const p = problems.get(root(i)) ?? { members: [], sourceToo: sourceToo[i]!, quiet: isQuiet(f) };
        p.members.push(f);
        problems.set(root(i), p);
    });
    return [...problems.values()];
}
