/**
 * Round 9 (l10nfix2), l10nfix2-3 without a browser: a Localization run that finished without checking some of its pages is "Done, N pages
 * not checked" on its Runs list badge, its agent's header and card, with its own help, and its run page says the same, never a bare "Done".
 *
 * A .tsx file: it imports the screens themselves, which the root tsconfig (no JSX) does not type-check.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

const { PARTLY_CHECKED_HELP, RUN_STATUS_HELP, runHelp, statusWords } = await import("../../web/src/features/agent-workspace/workspace.js");
const { RunStatus } = await import("../../web/src/features/agent-workspace/RunStatus.js");
const { friendlyJobErrors, jobLabel } = await import("../../web/src/lib/labels.js");
const { pagesCheckedNote, pagesNotCheckedNote } = await import("../../src/platform/testing-agents/rule-based.js");

const note = (n: number) => pagesNotCheckedNote(n, 24, " What went wrong: https://shop.test/de/about: HTTP 429; https://shop.test/fr/: net::ERR_TIMED_OUT.");
const run = (status: string, error: string | null) => ({ jobId: "j1", status, error, agentId: "localization", mode: "generate", createdAt: new Date().toISOString(), finishedAt: new Date().toISOString() }) as never;

describe("l10nfix2-3: a run that finished without checking some pages", () => {
    it("is 'Done, N pages not checked' on its badge, header and card, with its own help", () => {
        expect(statusWords({ status: "done", lastRun: run("PARTIALLY_COMPLETED", note(2)) })).toEqual({ label: "Done, 2 pages not checked", tone: "warning" });
        expect(statusWords({ status: "done", lastRun: run("PARTIALLY_COMPLETED", note(1)) }).label).toBe("Done, 1 page not checked");
        expect(renderToStaticMarkup(createElement(RunStatus, { job: run("PARTIALLY_COMPLETED", note(2)) }))).toContain("Done, 2 pages not checked");
        expect(runHelp(run("PARTIALLY_COMPLETED", note(2)), "done")).toBe(PARTLY_CHECKED_HELP);
    });

    it("a run that checked every page, found something or not, is still 'Done (when)' with the usual help", () => {
        for (const r of [run("PARTIALLY_COMPLETED", pagesCheckedNote(3)), run("COMPLETED", null)]) {
            expect(statusWords({ status: "done", lastRun: r })).toMatchObject({ label: expect.stringMatching(/^Done (just now|\d)/), tone: "success" });
            expect(runHelp(r, "done")).toBe(RUN_STATUS_HELP.done);
        }
    });

    it("its run page names it the same way and shows its sentence whole, not as the pages' own errors", () => {
        expect(jobLabel(run("PARTIALLY_COMPLETED", note(2)))).toEqual({ label: "Finished, 2 pages not checked", tone: "warning" });
        // Its sentence holds an HTTP 429 and a net::ERR: those are the pages', not an AI rate limit or a run that could not reach the site.
        expect(friendlyJobErrors(note(2))).toEqual([{ title: "Some pages could not be checked", body: note(2) }]);
    });
});
