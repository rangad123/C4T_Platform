/**
 * The agent-specific part of each agent's report (CONTRACT.md §4, RQ-D): from that agent's own outcome (agent-outcomes/<agent>.ts) and
 * the report's evidence index (one agent, its runs only), the sections, findings, limitations, objective, key numbers and verdict that
 * speak that agent's trade. The composer (compose.ts, RQ-C) adds the summary, scope, glossary and order. Pure: every fact comes from the
 * outcome, every citation from the index; nothing is invented, and nothing changes a finding's state, severity or confidence.
 */
import type { AgentId } from "../../testing-agents/agents.js";
import type { AgentReport, Claim, ReportFinding, ReportSection, Verdict } from "../agent-report.js";
import type { EvidenceIndex } from "../evidence.js";
import { accessibilitySections } from "./accessibility.js";
import { apiSections } from "./api.js";
import { localizationSections } from "./localization.js";
import { performanceSections } from "./performance.js";
import { responsiveSections } from "./responsive-ui.js";
import { securitySections } from "./security.js";
import { testGenerationSections } from "./test-generation.js";
import { uxSections } from "./ux.js";

export interface AgentSectionBuilder<T> {
    objective(o: T, scope: AgentReport["scope"]): string;
    sections(o: T, ev: EvidenceIndex): ReportSection[];
    findings(o: T, ev: EvidenceIndex): ReportFinding[];
    limitations(o: T, ev: EvidenceIndex): Claim[];
    metrics(o: T): Record<string, number>;
    verdict(o: T): Verdict;
    /** Its findings are already one per problem, so the report looks for no patterns among them (analysis.ts). */
    grouped?: boolean;
}

export const REPORT_SECTIONS: Record<AgentId, AgentSectionBuilder<any> | null> = {
    "test-generation": testGenerationSections,
    api: apiSections,
    accessibility: accessibilitySections,
    security: securitySections,
    "responsive-ui": responsiveSections,
    ux: uxSections,
    performance: performanceSections,
    chatbot: null,
    localization: localizationSections,
};
