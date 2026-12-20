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

/** A BCP-47 tag such as "en", "de-DE" or "zh-Hant-TW". */
const Tag = z
    .string()
    .trim()
    .max(35)
    .regex(/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,3}$/, "A language is written as a tag such as en, de-DE or pt-BR.");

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
    });

/** The settings checked, or the first problem as a plain sentence. */
export function checkLocalizationSettings(raw: unknown): { ok: true; settings: LocalizationSettings } | { ok: false; problem: string } {
    if (raw === undefined || raw === null) return { ok: false, problem: NEEDS_TWO_LOCALES };
    const r = LocalizationSettingsSchema.safeParse(raw);
    return r.success ? { ok: true, settings: r.data } : { ok: false, problem: r.error.issues[0]?.message ?? NEEDS_TWO_LOCALES };
}
