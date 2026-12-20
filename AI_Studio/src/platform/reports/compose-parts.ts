/**
 * The parts the production report flow composes with (reports/compose.ts composeAgentReport). One place wires every lane's module:
 * the evidence index and traceability check (reports/evidence.ts, RQ-B), the agent section builders (reports/sections/index.ts, RQ-D),
 * and the analysis (reports/analysis.ts, RQ-A).
 */
import { analyse } from "./analysis.js";
import type { ComposeParts } from "./compose.js";
import { assertTraceable, evidenceIndex } from "./evidence.js";
import { REPORT_SECTIONS } from "./sections/index.js";

export const REPORT_PARTS: ComposeParts<Awaited<ReturnType<typeof evidenceIndex>>> = {
    evidenceIndex,
    sections: REPORT_SECTIONS,
    analyse,
    assertTraceable,
};
