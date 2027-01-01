/**
 * The Localization agent's settings: which languages to compare and which one is the source. Shared by the server (saved settings, a run's
 * request, the refusal before a run starts) and the adapter; it imports nothing from the engine, so the server never loads the scanner.
 */
import { z } from "zod";

export const LOCALE_STRATEGIES = ["path", "query", "cookie"] as const;
export type LocaleStrategyKind = (typeof LOCALE_STRATEGIES)[number];
export const MAX_LOCALES = 10;

export const NEEDS_TWO_LOCALES = "Choose at least two languages: the source language and one to compare it with.";
export const BASELINE_NOT_CHOSEN = "The source language must be one of the chosen languages.";
export const NOT_A_TAG = "A language is written as a tag such as en, de-DE or pt-BR.";

/** A tag Intl can read, as the engine checks it (vendor/l10n-engine/packages/report/src/config.ts). */
export function isLanguageTag(tag: string): boolean {
    try {
        Intl.getCanonicalLocales(tag);
        return true;
    } catch {
        return false;
    }
}

/** A BCP-47 tag such as "en", "de-DE" or "zh-Hant-TW". */
const Tag = z
    .string()
    .trim()
    .max(35)
    .regex(/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,3}$/, NOT_A_TAG)
    // The engine refuses a tag Intl cannot read (en-12, en-US-US), after the run has crawled the site: refused here, before it starts.
    .refine(isLanguageTag, NOT_A_TAG);

export interface LocalizationSettings {
    locales: string[];
    baselineLocale: string;
    localeStrategy: LocaleStrategyKind;
}

export const LocalizationSettingsSchema = z
    .object({
        locales: z.array(Tag).min(2, NEEDS_TWO_LOCALES).max(MAX_LOCALES, `Choose at most ${MAX_LOCALES} languages.`),
        baselineLocale: Tag,
        localeStrategy: z.enum(LOCALE_STRATEGIES).default("path"),
    })
    .strict()
    .superRefine((s, ctx) => {
        const lower = s.locales.map((l) => l.toLowerCase());
        if (new Set(lower).size !== lower.length) ctx.addIssue({ code: "custom", path: ["locales"], message: "Each language can be chosen once." });
        if (!lower.includes(s.baselineLocale.toLowerCase())) ctx.addIssue({ code: "custom", path: ["baselineLocale"], message: BASELINE_NOT_CHOSEN });
    })
    // The engine matches the source language exactly: "en-us" with "en-US" chosen is "en-US".
    .transform((s) => ({ ...s, baselineLocale: s.locales.find((l) => l.toLowerCase() === s.baselineLocale.toLowerCase()) ?? s.baselineLocale }));

/**
 * What makes findings one row of the Outcome (agent-outcomes/localization.ts grouped): one check (its version left out), on one element,
 * with the same words, whatever the page or language. Here so that the run log (localization/index.ts doneEvent) counts the same rows.
 */
export const sameProblemKey = (f: { detector: string; category: string; element?: string | null; description: string }): string => JSON.stringify([f.detector.split("@")[0], f.category, f.element ?? null, f.description]);

/** The settings checked, or the first problem as a plain sentence. */
export function checkLocalizationSettings(raw: unknown): { ok: true; settings: LocalizationSettings } | { ok: false; problem: string } {
    if (raw === undefined || raw === null) return { ok: false, problem: NEEDS_TWO_LOCALES };
    const r = LocalizationSettingsSchema.safeParse(raw);
    return r.success ? { ok: true, settings: r.data } : { ok: false, problem: r.error.issues[0]?.message ?? NEEDS_TWO_LOCALES };
}
