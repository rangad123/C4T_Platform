/**
 * The parts the production report flow composes with (reports/compose.ts composeAgentReport). One place wires every lane's module:
 * the evidence index and traceability check (reports/evidence.ts, RQ-B), the agent section builders (reports/sections/index.ts, RQ-D),
 * the analysis and the optional AI summary (reports/analysis.ts, reports/narrative.ts, RQ-A).
 */
import type { EvidenceRef } from "./agent-report.js";
import { analyse } from "./analysis.js";
import type { ComposeParts, EvidenceSource } from "./compose.js";
import { assertTraceable, evidenceIndex } from "./evidence.js";
import { narrate } from "./narrative.js";
import { REPORT_SECTIONS } from "./sections/index.js";

/** An index with nothing registered (tests, and agents whose evidence is only their runs). */
export function emptyEvidence(): EvidenceSource {
    const refs: EvidenceRef[] = [];
    return { refs: () => [...refs], get: (id) => refs.find((r) => r.id === id) };
}

export const REPORT_PARTS: ComposeParts<Awaited<ReturnType<typeof evidenceIndex>>> = {
    evidenceIndex,
    sections: REPORT_SECTIONS,
    analyse,
    narrate,
    assertTraceable,
};
