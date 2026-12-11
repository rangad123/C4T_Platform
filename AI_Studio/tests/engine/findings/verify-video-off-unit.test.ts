/**
 * Video off for verification attempts (Phase 5 E2, spec Q6: a recording shows every value on screen and cannot be masked): the run's
 * Playwright config never records, whether asked or not. No browser, no AI.
 */
import { describe, expect, it } from "vitest";
import { runConfigOf } from "../../../src/engine/validation/runner.js";

describe("verification attempts record no video", () => {
    it("the run config: video off whether asked or not (owner 2026-11-24, V9); a runner's installed browser is kept either way", () => {
        expect(runConfigOf([], {})).toContain('video: "off"');
        const off = runConfigOf([], { video: false });
        expect(off).toContain('video: "off"');
        expect(off).not.toContain('video: { mode: "on"');
        const chrome = runConfigOf([], { video: false, browser: { channel: "chrome" } });
        expect(chrome).toContain('video: "off"');
        expect(chrome).toContain('channel: "chrome"');
        // Variants (cross-browser projects) inherit it from the shared `use`.
        expect(runConfigOf([{ name: "phone", device: "Pixel 7" }], { video: false })).toContain('video: "off"');
    });
});
