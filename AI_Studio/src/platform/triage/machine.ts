/**
 * The one fixed Bug Triage workflow (CONTRACT.md status machine): which decisions a person may take on a bug now, and what each does.
 * The server sends `allowedActions` with every bug; the web app never works it out again. The AI run's new → ai_analysed move is the
 * run's own and is not a decision.
 */
import { HttpError } from "../http/http-error.js";
import { DONE_STATUSES, type BugStatus, type DecisionAction, type TriageSettings } from "./types.js";

/** What the person holds in this project. */
export interface Can {
    write: boolean;
    approve: boolean;
}

export interface MachineBug {
    status: BugStatus;
    severity: string | null;
    priority: string | null;
    assignee_id: string | null;
}

const UNTRIAGED: readonly BugStatus[] = ["new", "ai_analysed", "in_review"];
const WORKING: readonly BugStatus[] = ["assigned", "in_progress", "reopened"];
const isOpen = (s: BugStatus) => !DONE_STATUSES.includes(s);

/** Needs tests.approve (everything else needs tests.write). */
const APPROVER_ACTIONS: readonly DecisionAction[] = ["APPROVE", "CLOSE", "NOT_A_BUG", "ACCEPT_MATCH", "UNDO"];
export const needsApprove = (a: DecisionAction): boolean => APPROVER_ACTIONS.includes(a);

/** The fields Approve needs that the bug still lacks; a field whose option is off has no control on the bug page, so it is not required. */
export function approveMissing(bug: MachineBug, settings: TriageSettings): Array<"severity" | "priority" | "assignee"> {
    const o = settings.options;
    return [o.severity && !bug.severity && ("severity" as const), o.priority && !bug.priority && ("priority" as const), o.assignment && !bug.assignee_id && ("assignee" as const)].filter((x) => x !== false);
}

/** Whether the bug's status lets the action happen at all, whoever asks. */
export function permitted(action: DecisionAction, bug: MachineBug, settings: TriageSettings): boolean {
    const s = bug.status;
    switch (action) {
        case "EDIT":
            return true;
        case "SET_CATEGORY":
        case "SET_SEVERITY":
        case "SET_PRIORITY":
        case "ACCEPT_RECOMMENDATION":
        case "REJECT_RECOMMENDATION":
            return UNTRIAGED.includes(s);
        case "APPROVE":
            return settings.options.approval && UNTRIAGED.includes(s);
        case "ASSIGN":
            return UNTRIAGED.includes(s) || WORKING.includes(s);
        case "START":
            // With approval and assignment both off the bug page has no control that moves a bug to Assigned, so work starts straight from review.
            return s === "assigned" || s === "reopened" || (!settings.options.approval && !settings.options.assignment && UNTRIAGED.includes(s));
        case "MARK_FIXED":
            return WORKING.includes(s);
        case "SEND_RETEST":
            return s === "fixed";
        case "VERIFY":
            return s === "retesting";
        case "REOPEN":
            return s === "retesting" || s === "verified" || s === "closed";
        case "CLOSE":
            return s === "verified" && settings.options.closure;
        case "REQUEST_INFO":
            return isOpen(s) && s !== "needs_info";
        case "NOT_A_BUG":
        case "ACCEPT_MATCH":
        case "REJECT_MATCH":
            return isOpen(s);
        case "RESUME":
            return s === "needs_info";
        case "UNDO":
            return s === "not_a_bug" || s === "duplicate";
        case "EXTERNAL_ISSUE":
            return true;
    }
}

const ALL_ACTIONS: readonly DecisionAction[] = [
    "EDIT", "SET_CATEGORY", "SET_SEVERITY", "SET_PRIORITY", "ACCEPT_RECOMMENDATION", "REJECT_RECOMMENDATION", "ACCEPT_MATCH", "REJECT_MATCH",
    "APPROVE", "ASSIGN", "START", "MARK_FIXED", "SEND_RETEST", "VERIFY", "REOPEN", "CLOSE", "REQUEST_INFO", "RESUME", "NOT_A_BUG", "UNDO", "EXTERNAL_ISSUE",
];

/** The decisions this person may take on the bug now. */
export function allowedActions(bug: MachineBug, settings: TriageSettings, can: Can): DecisionAction[] {
    return ALL_ACTIONS.filter((a) => (needsApprove(a) ? can.approve : can.write) && permitted(a, bug, settings));
}

/** The status a decision leads to (fields such as the assignee are set by the caller). Throws 409 or 400 with a sentence when refused. */
export function nextStatus(action: DecisionAction, bug: MachineBug, settings: TriageSettings): BugStatus {
    if (!permitted(action, bug, settings)) throw new HttpError(409, refusal(action, bug.status));
    const s = bug.status;
    switch (action) {
        case "EDIT":
            return s === "new" || s === "ai_analysed" || s === "needs_info" ? "in_review" : s;
        case "SET_CATEGORY":
        case "SET_SEVERITY":
        case "SET_PRIORITY":
        case "ACCEPT_RECOMMENDATION":
        case "REJECT_RECOMMENDATION":
            return "in_review";
        case "APPROVE": {
            const missing = approveMissing(bug, settings)[0];
            if (missing) throw new HttpError(400, missing === "assignee" ? "Choose who will fix it first." : `Set the ${missing} first.`);
            return "assigned";
        }
        case "ASSIGN":
            return WORKING.includes(s) ? s : settings.options.approval ? "in_review" : "assigned";
        case "START":
            return "in_progress";
        case "MARK_FIXED":
            return "fixed";
        case "SEND_RETEST":
            return "retesting";
        case "VERIFY":
            return "verified";
        case "REOPEN":
            return "reopened";
        case "CLOSE":
            return "closed";
        case "REQUEST_INFO":
            return "needs_info";
        case "NOT_A_BUG":
            return "not_a_bug";
        case "ACCEPT_MATCH":
            return "duplicate";
        case "RESUME":
        case "UNDO":
            return "in_review";
        case "REJECT_MATCH":
        case "EXTERNAL_ISSUE":
            return s;
    }
}

const WORDS: Partial<Record<BugStatus, string>> = { ai_analysed: "AI analysed", in_review: "in review", in_progress: "in progress", not_a_bug: "not a bug", needs_info: "waiting for information" };
const refusal = (action: DecisionAction, s: BugStatus) =>
    action === "CLOSE" && s === "verified"
        ? "Closing is switched off for this project: Verified is the end."
        : action === "APPROVE" && UNTRIAGED.includes(s)
        ? "Approval is switched off for this project: assign the bug instead."
        : `A bug that is ${WORDS[s] ?? s} cannot take this step (${action.toLowerCase().replace(/_/g, " ")}).`;
