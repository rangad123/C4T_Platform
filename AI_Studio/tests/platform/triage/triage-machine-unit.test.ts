/**
 * The Bug Triage workflow (CONTRACT.md status machine): every row of the table, the approval and closure switches, the approve
 * permission, and the moves the table does not allow. Expected statuses come from the table, not from a run of the code.
 */
import { describe, expect, it } from "vitest";
import { HttpError } from "../../../src/platform/http/http-error.js";
import { allowedActions, approveMissing, nextStatus, type MachineBug } from "../../../src/platform/triage/machine.js";
import { DEFAULT_TRIAGE_SETTINGS, type BugStatus, type DecisionAction, type TriageSettings } from "../../../src/platform/triage/types.js";

const ON = DEFAULT_TRIAGE_SETTINGS;
const off = (o: "approval" | "closure"): TriageSettings => ({ ...ON, options: { ...ON.options, [o]: false } });
const bug = (status: BugStatus, more: Partial<MachineBug> = {}): MachineBug => ({ status, severity: "high", priority: "P1", assignee_id: "u1", ...more });
const move = (action: DecisionAction, status: BugStatus, settings = ON, more: Partial<MachineBug> = {}) => nextStatus(action, bug(status, more), settings);
const refused = (f: () => unknown, status: number, text?: RegExp) => {
    try {
        f();
    } catch (e) {
        expect(e).toBeInstanceOf(HttpError);
        expect((e as HttpError).status).toBe(status);
        if (text) expect((e as HttpError).message).toMatch(text);
        return;
    }
    throw new Error("expected a refusal");
};
const everyone = { write: true, approve: true };

describe("triage machine: the table", () => {
    it("edits and AI review steps take new and AI-analysed bugs to In review, and keep In review there", () => {
        for (const a of ["EDIT", "SET_SEVERITY", "SET_PRIORITY", "SET_CATEGORY", "ACCEPT_RECOMMENDATION", "REJECT_RECOMMENDATION"] as const) {
            expect(move(a, "new")).toBe("in_review");
            expect(move(a, "ai_analysed")).toBe("in_review");
            expect(move(a, "in_review")).toBe("in_review");
        }
    });

    it("APPROVE needs severity, priority and an assignee, each with its own sentence, then the bug is Assigned", () => {
        for (const s of ["new", "ai_analysed", "in_review"] as const) expect(move("APPROVE", s)).toBe("assigned");
        refused(() => move("APPROVE", "in_review", ON, { severity: null }), 400, /^Set the severity first\.$/);
        refused(() => move("APPROVE", "in_review", ON, { priority: null }), 400, /^Set the priority first\.$/);
        refused(() => move("APPROVE", "in_review", ON, { assignee_id: null }), 400, /^Choose who will fix it first\.$/);
    });

    it("APPROVE does not require a field whose option is off (the bug page has no control for it)", () => {
        const noFields: TriageSettings = { ...ON, options: { ...ON.options, severity: false, priority: false, assignment: false } };
        expect(move("APPROVE", "in_review", noFields, { severity: null, priority: null, assignee_id: null })).toBe("assigned");
        refused(() => move("APPROVE", "in_review", { ...ON, options: { ...ON.options, severity: false } }, { severity: null, priority: null }), 400, /^Set the priority first\.$/);
        // What the bug page is sent as still missing follows the same options.
        expect(approveMissing(bug("in_review", { severity: null, priority: null, assignee_id: null }), ON)).toEqual(["severity", "priority", "assignee"]);
        expect(approveMissing(bug("in_review", { severity: null, priority: null, assignee_id: null }), noFields)).toEqual([]);
    });

    it("ASSIGN before triage: In review while approval is on, Assigned when it is off; a reassignment keeps the status", () => {
        for (const s of ["new", "ai_analysed", "in_review"] as const) {
            expect(move("ASSIGN", s)).toBe("in_review");
            expect(move("ASSIGN", s, off("approval"))).toBe("assigned");
        }
        for (const s of ["assigned", "in_progress", "reopened"] as const) expect(move("ASSIGN", s)).toBe(s);
    });

    it("work, fix, retest and verify", () => {
        expect(move("START", "assigned")).toBe("in_progress");
        expect(move("START", "reopened")).toBe("in_progress");
        for (const s of ["assigned", "in_progress", "reopened"] as const) expect(move("MARK_FIXED", s)).toBe("fixed");
        expect(move("SEND_RETEST", "fixed")).toBe("retesting");
        expect(move("VERIFY", "retesting")).toBe("verified");
        expect(move("REOPEN", "retesting")).toBe("reopened");
        expect(move("REOPEN", "verified")).toBe("reopened");
        expect(move("REOPEN", "closed")).toBe("reopened");
    });

    it("CLOSE takes a verified bug to Closed only while closure is on; nothing closes straight from Retesting", () => {
        expect(move("CLOSE", "verified")).toBe("closed");
        refused(() => move("CLOSE", "verified", off("closure")), 409, /Verified is the end/);
        refused(() => move("CLOSE", "retesting"), 409);
    });

    it("side exits from any open bug, and their way back", () => {
        for (const s of ["new", "ai_analysed", "in_review", "assigned", "in_progress", "fixed", "retesting", "reopened"] as const) {
            expect(move("REQUEST_INFO", s)).toBe("needs_info");
            expect(move("NOT_A_BUG", s)).toBe("not_a_bug");
            expect(move("ACCEPT_MATCH", s)).toBe("duplicate");
            expect(move("REJECT_MATCH", s)).toBe(s);
        }
        expect(move("RESUME", "needs_info")).toBe("in_review");
        expect(move("EDIT", "needs_info")).toBe("in_review");
        expect(move("UNDO", "not_a_bug")).toBe("in_review");
        expect(move("UNDO", "duplicate")).toBe("in_review");
        for (const s of ["new", "verified", "closed", "duplicate"] as const) expect(move("EXTERNAL_ISSUE", s)).toBe(s);
    });
});

describe("triage machine: refusals and allowed actions", () => {
    it("refuses moves the table does not have", () => {
        refused(() => move("START", "new"), 409);
        refused(() => move("MARK_FIXED", "fixed"), 409);
        refused(() => move("SEND_RETEST", "assigned"), 409);
        refused(() => move("VERIFY", "fixed"), 409);
        refused(() => move("REOPEN", "assigned"), 409);
        refused(() => move("SET_SEVERITY", "assigned"), 409);
        refused(() => move("ACCEPT_MATCH", "closed"), 409);
        refused(() => move("NOT_A_BUG", "verified"), 409);
        refused(() => move("UNDO", "in_review"), 409);
        refused(() => move("RESUME", "in_review"), 409);
        refused(() => move("APPROVE", "assigned"), 409);
        refused(() => move("APPROVE", "in_review", off("approval")), 409, /assign the bug instead/);
    });

    it("lists only what the bug's status allows and the person may do", () => {
        expect(allowedActions(bug("fixed"), ON, everyone).filter((a) => a !== "EDIT" && a !== "EXTERNAL_ISSUE").sort()).toEqual(["ACCEPT_MATCH", "NOT_A_BUG", "REJECT_MATCH", "REQUEST_INFO", "SEND_RETEST"]);
        expect(allowedActions(bug("verified"), ON, everyone)).toContain("CLOSE");
        expect(allowedActions(bug("verified"), off("closure"), everyone)).not.toContain("CLOSE");
        expect(allowedActions(bug("in_review"), off("approval"), everyone)).not.toContain("APPROVE");
        expect(allowedActions(bug("in_review"), ON, everyone)).toEqual(expect.arrayContaining(["APPROVE", "ASSIGN"]));
        // Approval and assignment both off: nothing can reach Assigned, so Start work is offered from review.
        const neither: TriageSettings = { ...ON, options: { ...ON.options, approval: false, assignment: false } };
        expect(allowedActions(bug("in_review"), neither, everyone)).toContain("START");
        expect(allowedActions(bug("in_review"), off("approval"), everyone)).not.toContain("START");
    });

    it("leaves approver steps out for a person who can only write, and everything out for a reader", () => {
        const writer = allowedActions(bug("in_review"), ON, { write: true, approve: false });
        expect(writer).toContain("ASSIGN");
        expect(writer).toContain("REQUEST_INFO");
        for (const a of ["APPROVE", "NOT_A_BUG", "ACCEPT_MATCH", "UNDO", "CLOSE"] as const) expect(writer).not.toContain(a);
        expect(allowedActions(bug("verified"), ON, { write: true, approve: false })).not.toContain("CLOSE");
        expect(allowedActions(bug("not_a_bug"), ON, { write: false, approve: true })).toEqual(["UNDO"]);
        for (const s of ["new", "fixed", "closed"] as const) expect(allowedActions(bug(s), ON, { write: false, approve: false })).toEqual([]);
    });
});
