/**
 * For screens drawn to HTML without a browser: stand-ins for the reads in web/src/lib/hooks.ts
 * (`vi.mock(".../lib/hooks.js", () => import("../fixtures/web-screen.js"))`), and what a person sees before opening any fold.
 */
/** What each address answers, by its start; an Error is a read that failed, and no answer is one still loading. */
export const answers = new Map<string, unknown>();
export const useFetch = (path: string | null) => {
    const a = path === null ? undefined : [...answers].find(([k]) => path.startsWith(k))?.[1];
    const error = a instanceof Error ? a : undefined;
    return { data: error ? undefined : a, error, loading: path !== null && !a, reload: async () => undefined };
};
export const useOnFinish = () => undefined;

/** The text on the page, each closed <details> leaving its summary only. */
export function closed(html: string): string {
    const out = html.replace(/<details(?![^>]* open)[^>]*><summary[^>]*>((?:(?!<details|<\/summary>)[\s\S])*)<\/summary>(?:(?!<details|<\/details>)[\s\S])*<\/details>/g, "$1");
    return out === html ? html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ") : closed(out);
}
