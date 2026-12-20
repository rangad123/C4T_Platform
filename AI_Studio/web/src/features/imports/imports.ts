/** Shapes of the Maestro import answer (see src/platform/authoring/imports-routes.ts). */
export interface MaestroFlowReport {
    file: string;
    status: "converted" | "skipped";
    reason?: string;
    title?: string;
    kind?: "mobile" | "web";
    convertedSteps: number;
    checks: number;
    notes: Array<{ step: number; command: string; level: "skipped" | "adjusted"; reason: string }>;
    variables: Array<{ name: string; placeholder: string }>;
}

export interface ImportAnswer {
    dryRun: boolean;
    jobId: string | null;
    /** Asked to run them, but they were not run (tests are switched off on this server). */
    notRun?: string;
    imported: Array<{ file: string; id?: string; testId?: string; title?: string; kind?: string }>;
    skipped: Array<{ file: string; reason: string }>;
    reports: MaestroFlowReport[];
}

/**
 * What a "Tests as JSON" file (GET /api/projects/:id/specs, or a plain list of specs) posts to Import: the specs, and the shared elements and
 * reusable steps the export brought along, so tests that use them import into another project too. Undefined when there is no spec list.
 */
export function specImportBody(json: unknown): { specs: unknown[]; objects?: unknown[]; blocks?: unknown[] } | undefined {
    if (Array.isArray(json)) return { specs: json };
    const o = (json ?? {}) as { specs?: unknown; objects?: unknown; blocks?: unknown };
    if (!Array.isArray(o.specs)) return undefined;
    return { specs: o.specs, ...(Array.isArray(o.objects) ? { objects: o.objects } : {}), ...(Array.isArray(o.blocks) ? { blocks: o.blocks } : {}) };
}
