// Phase 4 T22: every detector id the engine can emit (version suffix dropped, as in fingerprints), with what it means and
// how to fix it. catalogue.test.ts fails if a detector in the code is missing here or an entry has no detector behind it.

export interface DetectorInfo { title: string; description: string; fix: string; optIn?: true }

export const DETECTORS: Record<string, DetectorInfo> = {
  'resources/validate': {
    title: 'Resource file validation',
    description: 'Checks translation files against the base locale: syntax, duplicate and missing keys, placeholders, ICU and plural forms, untranslated or stale values, glossary terms.',
    fix: 'Edit the target resource file at the reported line so it matches the base message (keys, placeholders, plural categories).',
  },
  'resources/consistency': {
    title: 'Resource consistency',
    description: 'A select or plural without the required "other" branch (actionable); select keys a target lacks or adds, and placeholders that differ between targets of a key the base lacks (review candidates: a language may need them).',
    fix: 'Add the "other" branch. For review candidates, confirm the target language really needs (or does not need) the extra or missing forms.',
  },
  'resources/plural-render': {
    title: 'Wrong plural form on the page',
    description: 'Visible text uses one plural branch of a resource message for a number that the locale\'s plural rules (Intl.PluralRules) put in another branch. Judged only when one message matches unambiguously and the number round-trips in the locale.',
    fix: 'Pass the real count to the message formatter (not a fixed category), and use the locale\'s plural rules rather than English ones.',
  },
  'checks/text-leak': {
    title: 'Implementation text shown to users', optIn: true,
    description: 'Visible text or an accessible name shows unformatted ICU syntax, an unreplaced placeholder ({x}, {{x}}, ${x}, %s), markup or entities as text; or a heading or control is completely empty (review candidate). Code samples and translate="no" are excluded.',
    fix: 'Format the message with its values before rendering it, render markup as markup, and give every heading and control its text.',
  },
  'checks/page-language': {
    title: 'Page language',
    description: 'The html lang attribute is missing, invalid, or names another language than the locale being shown.',
    fix: 'Set <html lang> to the BCP 47 tag of the locale actually rendered.',
  },
  'checks/collation': {
    title: 'Locale sort order',
    description: 'A list, select or table that is otherwise sorted is not in the order of the locale\'s collation.',
    fix: 'Sort with Intl.Collator for the page locale (or on the server with the locale\'s collation).',
  },
  'checks/rtl': {
    title: 'Right-to-left layout',
    description: 'On an RTL locale: missing dir="rtl", left-to-right computed direction, physical text alignment, or layout that does not mirror.',
    fix: 'Set dir="rtl" on html for RTL locales and use logical CSS properties (margin-inline-start, text-align: start).',
  },
  'checks/overflow': {
    title: 'Text overflow',
    description: 'Text is clipped by or overflows its container in this locale.',
    fix: 'Let the container grow (no fixed width or height), allow wrapping, or shorten the translation.',
  },
  'checks/predictive-overflow': {
    title: 'Predicted overflow (pseudo-localization)',
    description: 'Expanding the text by the typical translation growth makes it overflow or clip: a likely future layout bug.',
    fix: 'Give the element room for about 30-40% longer text, or allow wrapping.',
  },
  'checks/locale-format': {
    title: 'Locale formatting', optIn: true,
    description: 'A date, time, number, currency or time zone in markup is not formatted for the page locale.',
    fix: 'Format values with Intl.DateTimeFormat / Intl.NumberFormat for the page locale instead of a fixed pattern.',
  },
  'checks/overlap': {
    title: 'Element overlap', optIn: true,
    description: 'Visible elements overlap each other in this locale.',
    fix: 'Use layouts that grow with the content (flex or grid with wrapping) instead of absolute positions or fixed sizes.',
  },
  'checks/horizontal-scroll': {
    title: 'Horizontal scroll', optIn: true,
    description: 'The page scrolls horizontally at this viewport width.',
    fix: 'Find the element wider than the viewport (often long untranslated words or fixed widths) and let it wrap or shrink.',
  },
  'checks/pseudo-hard-coded': {
    title: 'Hard-coded text (pseudo-localization)', optIn: true,
    description: 'On a page rendered with pseudo-localized resources (l10n-scan --pseudo), visible text that stayed plain ASCII outside the pseudo brackets: it was not loaded from a resource.',
    fix: 'Move the text into the resource files and render it through the i18n library.',
  },
  'checks/missing-glyph': {
    title: 'Missing glyph', optIn: true,
    description: 'Visible characters that no font in this rendering environment can draw: they show as the missing-glyph box. Environment-relative: the OS, browser and font set are in the evidence; never compare across OSes.',
    fix: 'Ship a web font that covers the characters, or add a font-family fallback that does; check that the text is not mis-encoded.',
  },
  'checks/layout-diff': {
    title: 'Layout change across locales', optIn: true,
    description: 'Compared with the same page in the source locale (elements matched by their structural path): an element now leaves its container, overlaps a sibling it did not overlap, or moved to another line of its flex or grid layout (review candidate). Size and position changes from longer text alone are not reported.',
    fix: 'Let the container grow with its content (no fixed height or absolute offsets sized for the source text), and allow wrapping where a row must fit longer labels.',
  },
  'checks/mojibake': {
    title: 'Mis-encoded text (mojibake)', optIn: true,
    description: 'Visible text or an aria-label, alt, placeholder or title shows UTF-8 read as Windows-1252 or Latin-1 ("Ã©" for é, "â€™" for ’, "ÐŸÑ€Ð¸" for При). Reported only when the run decodes back to valid UTF-8; the repaired text is in "expected".',
    fix: 'Serve and read every file and response as UTF-8 (Content-Type charset, <meta charset="utf-8">, database and file encodings), and repair strings that were already stored garbled.',
  },
  'checks/coverage': {
    title: 'Part of the page not checked',
    description: 'A visible cross-origin frame or a closed shadow root: the checks cannot see inside it, so its content was not checked. Informational; it lists what the scan could not cover.',
    fix: 'Scan the frame\'s own origin as a separate page (in scope), or test the component in a page where its shadow root is open.',
  },
  'explorer/untranslated-rendered-text': {
    title: 'Untranslated rendered text',
    description: 'Visible text in a target locale is the same as on the base-locale page, or a resource message is missing or stale in the target.',
    fix: 'Translate the string in the target locale\'s resources, or add it to the allowlist if it is a brand or code.',
  },
  'explorer/hard-coded-candidate': {
    title: 'Hard-coded text candidate', optIn: true,
    description: 'Base-locale text that no resource message renders: probably hard-coded in the markup.',
    fix: 'Move the text into the resource files and render it through the i18n library.',
  },
  'explorer/locale-format': {
    title: 'Locale formatting across locales',
    description: 'A value formatted for the base locale stays in that format on the same state in a target locale: on explored states, and (scan) on the fixed pages of the same route.',
    fix: 'Format the value with the Intl API for the active locale.',
  },
  'explorer/broken-locale-route': {
    title: 'Broken localized route',
    description: 'A locale switch or localized link fails (HTTP 400 or above) or lands in another locale.',
    fix: 'Make every localized route exist in each locale and keep the locale when following links.',
  },
  'explorer/locale-not-persisted': {
    title: 'Locale not persisted',
    description: 'The chosen locale is lost after a reload or an in-app navigation.',
    fix: 'Keep the locale in the URL, a cookie or storage, and read it on every route.',
  },
  'explorer/locale-negotiation': {
    title: 'Locale negotiation',
    description: 'A browser asking for a regional locale (e.g. de-AT) opened the site in a locale that is not a legitimate fallback.',
    fix: 'Negotiate Accept-Language with fallbacks (de-AT to de) before defaulting to the base locale.',
  },
  'explorer/lost-state': {
    title: 'Lost input on locale switch',
    description: 'Values the user typed are empty after a locale switch or reload.',
    fix: 'Keep form state across the switch (client state or a draft in storage), or warn before discarding it.',
  },
  'explorer/input-roundtrip': {
    title: 'Non-ASCII input round trip',
    description: 'A submitted non-ASCII value comes back corrupted (encoding or normalization).',
    fix: 'Use UTF-8 end to end (form encoding, server decoding, database collation) and avoid lossy normalization.',
  },
  'linguistic-ai/review': {
    title: 'AI linguistic review', optIn: true,
    description: 'An LLM (config "aiReview") flagged a resource translation for a meaning error, a glossary term not used, wrong register or formality, or an untranslated fragment. A review candidate unless a deterministic check flags the same key and locale; the model\'s reason, model id and prompt version are the evidence.',
    fix: 'Have a linguist check the target string against the source and the glossary; correct the translation or dismiss the finding.',
  },
};

/** Catalogue entry of a finding's detector ("checks/overflow@1" → checks/overflow). */
export const detectorInfo = (detector: string): DetectorInfo | undefined => DETECTORS[detector.split('@')[0]];
