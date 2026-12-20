// Adapted from docusign/pangaea@fb981c0d5211bfc6def0aa7ae9cc95d6931db710:packages/core/src/analyzers/language/languageAnalyzer.ts (MIT, © 2026 Docusign, Inc.). Modified: kept only the html[lang] presence rule; added BCP 47 validity (Intl.getCanonicalLocales + 2-3 letter primary subtag) and a match against the expected locale. The text-language strategy (franc-min) is not included.
import type { Check } from './shared.ts';
import { finding } from './shared.ts';

const DETECTOR = 'checks/page-language@1';

/** Returns the reason `tag` is not a usable BCP 47 language tag, or null. */
export function invalidLangReason(tag: string): string | null {
  try {
    Intl.getCanonicalLocales(tag);
  } catch {
    return 'not well-formed BCP 47';
  }
  // 4-letter subtags are reserved and 5-8 letter ones have never been registered, so "english" is syntactically valid but meaningless.
  if (!/^[a-z]{2,3}$/i.test(new Intl.Locale(tag).language)) return 'primary language subtag must be 2-3 letters (ISO 639)';
  return null;
}

export const pageLanguageCheck: Check = {
  id: 'page-language',
  async run(page, ctx) {
    const raw = await page.evaluate(() => document.documentElement.getAttribute('lang'));
    const lang = raw?.trim() ?? '';
    const expected = ctx.expectedLocale ?? ctx.locale;
    const base = { category: 'language', method: 'deterministic', detector: DETECTOR, element: 'html', confidence: 1 } as const;
    const evidence = [{ kind: 'dom' as const, summary: `html[lang]=${raw === null ? '(absent)' : JSON.stringify(raw)}`, data: { attribute: raw, expectedLocale: expected } }];

    if (!lang) {
      return [finding(page, ctx, { ...base, subcategory: 'missing-lang', severity: 'major',
        description: 'The <html> element has no lang attribute.', expected: `lang="${expected}"`, actual: raw === null ? 'no lang attribute' : 'empty lang attribute', evidence })];
    }
    const reason = invalidLangReason(lang);
    if (reason) {
      return [finding(page, ctx, { ...base, subcategory: 'invalid-lang', severity: 'major',
        description: `html[lang]="${lang}" is not a valid BCP 47 language tag (${reason}).`, expected: `a valid tag such as "${expected}"`, actual: lang, evidence })];
    }
    const got = new Intl.Locale(lang), want = new Intl.Locale(expected);
    const canonical = Intl.getCanonicalLocales(lang)[0];
    const data = { attribute: raw, canonical, expectedLocale: expected };
    // A configured fallback (de-AT → de) is as good as the expected locale: same language, no conflicting script or region.
    const fits = (f: string) => { try { const w = new Intl.Locale(f); return got.language === w.language && !(['script', 'region'] as const).some((k) => got[k] && w[k] && got[k] !== w[k]); } catch { return false; } };
    if (ctx.fallbackLocales?.some(fits)) return [];
    if (got.language !== want.language) {
      return [finding(page, ctx, { ...base, subcategory: 'lang-mismatch', severity: 'major',
        description: `Page declares language "${lang}" but the expected locale is "${expected}".`, expected, actual: lang,
        evidence: [{ kind: 'dom', summary: `declared language "${got.language}" != expected "${want.language}"`, data }] })];
    }
    // Same language; a less specific tag ("de" for "de-CH") is fine, a conflicting script or region is not.
    const conflict = (['script', 'region'] as const).filter((k) => got[k] && want[k] && got[k] !== want[k]);
    if (conflict.length) {
      return [finding(page, ctx, { ...base, subcategory: 'lang-mismatch', severity: 'minor',
        description: `Page declares "${lang}" but the expected locale is "${expected}" (${conflict.join(' and ')} differ).`, expected, actual: lang,
        evidence: [{ kind: 'dom', summary: conflict.map((k) => `${k} ${got[k]} != ${want[k]}`).join('; '), data }] })];
    }
    return [];
  },
};
