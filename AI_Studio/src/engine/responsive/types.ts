/**
 * The responsive engine's report (CONTRACT.md §7, PF3 → PF4): saved as the `responsive-report` text artifact `responsive-<n>.json`.
 * No imports, so the platform's outcome and report code read it without pulling in Playwright.
 */
export const RESPONSIVE_REPORT_KIND = "responsive-report";

export type ResponsiveKind =
    | "overflow-x"
    | "offscreen"
    | "overlap"
    | "clipped-text"
    | "nav-broken"
    | "media-overflow"
    | "image-scaling"
    | "fixed-covers"
    | "modal-overflow"
    | "form-unusable"
    | "table-breaks"
    | "tap-target"
    | "hidden-content"
    | "breakpoint-transition"
    | "small-text"
    | "meta-viewport"
    | "script-error";

export interface ViewportRef {
    id: string;
    width: number;
    height: number;
}

export interface ResponsiveFinding {
    id: string;
    title: string;
    path: string;
    /** The first (smallest) viewport it was seen at. */
    viewport: ViewportRef;
    /** The other viewports where the same defect (path, kind, selector) was seen. */
    alsoAt?: ViewportRef[];
    /** Other pages where the same element shows the same defect (a shared header or footer), with the viewport ids it shows at there. */
    alsoOn?: Array<{ path: string; viewports: string[] }>;
    kind: ResponsiveKind;
    observed: string;
    expected: string;
    actual: string;
    steps: string[];
    /** Artifact ids of screenshots (saveImageArtifact's answer); a name ends `__step<N>.jpg`, N the 1-based index into `steps`. */
    evidence: string[];
    severity: "critical" | "high" | "medium" | "low";
    impact: string;
    confidence: "high" | "medium" | "low";
    remediation: string;
    selector?: string;
}

export interface ResponsiveReport {
    version: 1;
    viewports: Array<{ id: string; label: string; width: number; height: number; isMobile: boolean; hasTouch: boolean; deviceScaleFactor: number }>;
    /** `tested`: the viewport ids that really ran. An infrastructure or page-load problem is a `notTested` reason, never a finding. */
    /** `signedIn`: measured with the run's saved sign-in (a page a visitor cannot open). */
    pages: Array<{ path: string; tested: string[]; notTested: Array<{ viewport: string; reason: string }>; shots?: Record<string, string>; signedIn?: true }>;
    /** What the run did not cover, in plain sentences for the report's scope (signed-in pages, breakpoint probes on some pages only). */
    coverageNotes?: string[];
    findings: ResponsiveFinding[];
    /** The layout edges found in the app's CSS (or the framework fallback), the widths probed either side of them, and the pages measured at every one of those widths. */
    breakpoints?: { edges: number[]; source: "css" | "fallback"; probed: number[]; pages?: string[] };
}
