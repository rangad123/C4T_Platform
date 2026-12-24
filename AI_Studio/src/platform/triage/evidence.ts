/**
 * What the AI is shown and the check that it cites only that (port of Crowd4Test's triage ai/evidence.ts). Pure.
 */
import { z } from "zod";
import type { ReportFacts } from "./extract.js";

export const evidenceRefSchema = z.object({
    /** bug, profile or issue; any other type names no row and is dropped by verifiedEvidence. */
    type: z.string().min(1).max(30),
    id: z.string().min(1),
    /** e.g. "stepsToReproduce", "actualResult" for a bug ref. */
    field: z.string().max(60).optional(),
    /** Verbatim text from that field; a ref without one, or whose quote is not in that field, is dropped. */
    quote: z.string().max(300).optional(),
});
export type EvidenceRef = z.infer<typeof evidenceRefSchema>;

/** One bug as the AI reads it. The field names are the ones the prompts' evidence refs name. */
export interface AiReport {
    bugId: string;
    reference: string;
    title: string;
    description: string | null;
    stepsToReproduce: string | null;
    expectedResult: string | null;
    actualResult: string | null;
    environment: string | null;
    featureName: string | null;
    severity: string | null;
    category: string | null;
    status: string;
    profile: ReportFacts | null;
}

/** The data of one analysis or comparison. history = earlier bugs of the project with a root cause (context only). */
export interface AiInput {
    reports: AiReport[];
    history?: { issues: { id: string; reference: string; title: string; status: string; rootCause: string | null; component: string | null }[] };
}

type Rows = Map<string, Record<string, string>>;

/** The text fields of each row an evidence ref may point at, keyed `${type}:${id}`. */
export function rowsOf(...inputs: AiInput[]): Rows {
    const rows: Rows = new Map();
    const put = (type: string, id: string, fields: Record<string, unknown>) => {
        const text: Record<string, string> = {};
        for (const [k, v] of Object.entries(fields)) {
            if (v === null || v === undefined) continue;
            text[k] = typeof v === "string" ? v : JSON.stringify(v);
        }
        rows.set(`${type}:${id}`, text);
    };
    for (const input of inputs) {
        for (const { profile, bugId, ...r } of input.reports) {
            put("bug", bugId, r);
            if (profile) {
                const { errorSignature, urls, endpoints, stackFrames, components, environment, missingInfo } = profile;
                put("profile", bugId, { errorSignature, urls, endpoints, stackFrames, components, environment, missingInfo });
            }
        }
        for (const { id, ...i } of input.history?.issues ?? []) put("issue", id, i);
    }
    return rows;
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

/**
 * The refs that point at a row of this input, name one of its fields and quote text really in that field. A model may not cite what it
 * was not shown, and naming a field without a quote proves nothing.
 */
export function verifiedEvidence(rows: Rows, refs: EvidenceRef[]): EvidenceRef[] {
    return refs.filter((ref) => {
        const row = rows.get(`${ref.type}:${ref.id}`);
        if (!row) return false;
        if (ref.field === undefined || !Object.hasOwn(row, ref.field)) return false;
        const quote = norm(ref.quote ?? "");
        return quote.length > 0 && norm(row[ref.field]!).includes(quote);
    });
}

/** A ref that must carry a verbatim quote (impact roles and flags). */
export type QuotedRef = EvidenceRef & { quote: string };

/** An impact role stays only when its quote is really in the input and holds the role's own words; a flag only when its quote is there. */
export function checkedImpact<V extends { roles?: { role: string; evidence: QuotedRef }[]; flags?: { flag: string; evidence: QuotedRef }[] }>(
    rows: Rows,
    v: V,
): V {
    // Earlier bugs are context only: a flag quoted from one of them says nothing about this bug.
    const quoted = (ref: EvidenceRef) => ref.type !== "issue" && verifiedEvidence(rows, [ref]).length === 1;
    const roles = v.roles?.filter((r) => quoted(r.evidence) && norm(r.evidence.quote).includes(norm(r.role)));
    const flags = v.flags?.filter((f) => quoted(f.evidence));
    return { ...v, ...(roles && { roles }), ...(flags && { flags }) };
}
