/** A failed first read of a job's events is "could not read", never an empty list that a page reads as "nothing found" (web/src/lib/stream.ts afterRead). */
import { describe, expect, it } from "vitest";
import { afterRead, type SeenEvents } from "../../web/src/lib/stream.js";

const row = { id: 7, stage: "s", kind: "possible_defect", level: "info", message: "m", createdAt: "" };
const fresh: SeenEvents = { jobId: "j", rows: [], loaded: false };

describe("afterRead", () => {
    it("marks a failed first read, and clears the mark when a later read works", () => {
        const failed = afterRead(fresh, "j", [], true);
        expect(failed.failed).toBe(true);
        const ok = afterRead(failed, "j", [], false);
        expect(ok.failed).toBeUndefined();
        expect(ok.loaded).toBe(true);
    });

    it("keeps what is shown when a later read fails", () => {
        const have = afterRead(fresh, "j", [row], false);
        expect(afterRead(have, "j", [], true)).toBe(have);
    });
});
