/**
 * Manual test cases: the checks a person does by hand (exploratory, visual, hardware, "ask the finance team").
 *
 * Pure types and validation, shared by the API, the import/export code and the tests. Every piece of text is untrusted:
 * it is trimmed, stripped of control characters and length-capped here, and escaped again wherever it is shown.
 */
import { z } from "zod";
import { CASE_DATA_KINDS, MAX_CASE_DATA, type CaseData } from "../spec/schema.js";

export const PRIORITIES = ["critical", "high", "medium", "low"] as const;
export type CasePriority = (typeof PRIORITIES)[number];
/** Whether a written case can be checked by a tool (a test script can be made from it) or needs a person. */
export const CASE_AUTOMATION = ["automated", "manual"] as const;
export type CaseAutomation = (typeof CASE_AUTOMATION)[number];

/** Per project (owner 2026-11-20, FX15). */
export const MAX_CASES = 5000;
export const MAX_STEPS = 30;
export const MAX_TITLE = 160;
export const MAX_AREA = 80;
export const MAX_STEP_TEXT = 500;
export const MAX_REQUIREMENT = 500;
export const MAX_LINKED = 50;
export const DEFAULT_AREA = "General";
/** Slot 69 (founder 2026-11-19, SPEC R6): what a case imported from the test case workbook keeps. */
export const MAX_PRECONDITIONS = 20;
export const MAX_EXPECTED = 2000;
export const MAX_PAGE = 300;
export const MAX_SOURCE_REF = 64;

/** Control characters other than newline and tab never belong in a title or a step. */
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
export const clean = (s: string): string => s.replace(/\r\n?/g, "\n").replace(CONTROL, "").trim();

const text = (max: number, what: string) =>
    z
        .string({ error: (iss) => (iss.input === undefined ? `${what} is required` : `${what} must be text`) })
        .transform(clean)
        .pipe(z.string().min(1, `${what} is required`).max(max, `${what} can be at most ${max} characters`));
const optionalText = (max: number, what: string) =>
    z
        .string()
        .transform(clean)
        .pipe(z.string().max(max, `${what} can be at most ${max} characters`));

export const ManualStepSchema = z.object({
    action: text(MAX_STEP_TEXT, "A step’s action"),
    expected: optionalText(MAX_STEP_TEXT, "A step’s expected result").default(""),
});
export type ManualStep = z.infer<typeof ManualStepSchema>;

/** A case's test data as stored (migration slot 87) and backed up; caseDataOf reads it back leniently. */
export const CaseTestDataSchema = z
    .array(
        z.object({
            field: text(200, "A test data field"),
            kind: z.enum(CASE_DATA_KINDS, { error: () => "A test data kind is valid, invalid or boundary" }),
            value: optionalText(500, "A test data value").default(""),
            missing: z.boolean().default(false),
        }),
    )
    .max(MAX_CASE_DATA, `A case can have at most ${MAX_CASE_DATA} test data values`);

export const ManualCaseInputSchema = z.object({
    title: text(MAX_TITLE, "The title"),
    steps: z.array(ManualStepSchema).max(MAX_STEPS, `A case can have at most ${MAX_STEPS} steps`).default([]),
    area: optionalText(MAX_AREA, "The area")
        .default(DEFAULT_AREA)
        .transform((a) => a || DEFAULT_AREA),
    priority: z.enum(PRIORITIES).default("medium"),
    linkedTestIds: z.array(z.string().min(1).max(100)).max(MAX_LINKED, `A case can be linked to at most ${MAX_LINKED} tests`).default([]),
    requirement: optionalText(MAX_REQUIREMENT, "The requirement").default(""),
    /** Absent: a new case is Manual, a changed case keeps its type. */
    automation: z.enum(CASE_AUTOMATION, { error: () => "The type is automated or manual" }).optional(),
    /** The requirement record the case comes from (Requirements place). Absent keeps it on a change; null clears it. */
    requirementId: z.string().min(1).max(64).nullable().optional(),
    /** What must be true before the case starts, one per entry. Absent: a new case has none, a changed case keeps its own. */
    preconditions: z
        .array(optionalText(MAX_STEP_TEXT, "A precondition"))
        .max(MAX_PRECONDITIONS, `A case can have at most ${MAX_PRECONDITIONS} preconditions`)
        .transform((xs) => xs.filter(Boolean))
        .optional(),
    /** The case's expected result as a whole (one or more lines). Absent: empty on a new case, kept on a change. */
    expected: optionalText(MAX_EXPECTED, "The expected result").optional(),
    /** The page the case is about (its path, as the workbook's Page column). Absent: empty on a new case, kept on a change. */
    page: optionalText(MAX_PAGE, "The page").optional(),
    /** Where the case came from: the workbook's ID (TC-007) for an imported case. Absent: empty on a new case, kept on a change. */
    sourceRef: optionalText(MAX_SOURCE_REF, "The source ID").optional(),
    /** Its valid, invalid and boundary values (sheet item 31), as the AI wrote them from its requirement. Absent: none on a new case, kept on a change. */
    testData: CaseTestDataSchema.optional(),
});
export type ManualCaseInput = z.infer<typeof ManualCaseInputSchema>;

export interface ManualCase extends Omit<ManualCaseInput, "automation" | "requirementId" | "preconditions" | "expected" | "page" | "sourceRef" | "testData"> {
    preconditions: string[];
    testData: CaseData[];
    expected: string;
    page: string;
    sourceRef: string;
    id: string;
    /** The case's number in its project (1, 2, ...), shown as `ref`. */
    number: number;
    /** TC-001: the id people read. */
    ref: string;
    automation: CaseAutomation;
    requirementId: string | null;
    createdAt: string;
    updatedAt: string;
}

/** The id people read for a case's number: TC-001, TC-002, ... TC-1000. */
export const caseRef = (n: number): string => `TC-${String(n).padStart(3, "0")}`;

export const RESULTS = ["not_run", "passed", "failed", "blocked", "skipped"] as const;
export type ManualResult = (typeof RESULTS)[number];
export const MAX_NOTE = 1000;
export const MAX_NAME = 80;

/** Words for the results, used by the page, the report and the issue text. */
export const RESULT_LABEL: Record<ManualResult, string> = { not_run: "Not run", passed: "Passed", failed: "Failed", blocked: "Blocked", skipped: "Skipped" };

export const ResultInputSchema = z.object({
    result: z.enum(RESULTS),
    /** Absent keeps the note already there; an empty string clears it. */
    note: optionalText(MAX_NOTE, "The note").optional(),
    by: optionalText(MAX_NAME, "The name").optional(),
});
export type ResultInput = z.infer<typeof ResultInputSchema>;

/** Rank used to order cases: critical first. */
export const priorityRank = (p: CasePriority): number => PRIORITIES.indexOf(p);

/** Duplicate key used by import: the same title in the same area counts as the same case. */
export const caseKey = (c: { title: string; area: string }): string => `${c.area.toLowerCase()}\u0000${c.title.toLowerCase()}`;
