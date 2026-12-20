// Localized input variations, deterministic for a seed. Harmless text only: no script payloads,
// no real-looking personal data, no credentials (emails use the reserved .test TLD, phones the 555-01xx fiction range).
import type { UiElement } from './state.ts';

export interface InputVariant { variant: string; value: string }

const POOLS = {
  cjk: ['日本語の入力テスト', '中文输入测试文本', '한국어 입력 테스트'],
  cyrillic: ['Проверка ввода текста', 'Съешь же ещё этих мягких булок'],
  devanagari: ['हिन्दी पाठ परीक्षण', 'नमस्ते दुनिया'],
  'rtl-arabic': ['اختبار إدخال النص', 'مرحبا بالعالم'],
  'rtl-hebrew': ['בדיקת קלט טקסט', 'שלום עולם'],
  'mixed-direction': ['abc שלום 123 עולם', 'Item 42 تم الشحن (ok)'],
  combining: ['été Å ñ', 'Z̵a̶l̷g̸ö'],
  emoji: ['😀👍🏽 👨‍👩‍👧 🇩🇪', '𝔘𝔫𝔦𝔠𝔬𝔡𝔢 𠜎𠜱 🧪'],
  punctuation: [`"double" 'single' «guillemets» „low“ & <angle> brackets`, `‘’ “” ‹› — – … & < > / \\ % #`],
} as const;

// All BMP, so string length == UTF-16 code units == what maxlength counts.
const FILLER = 'Aä字1Ж';

const CURRENCY: Record<string, string> = {
  US: 'USD', GB: 'GBP', CH: 'CHF', JP: 'JPY', CN: 'CNY', TW: 'TWD', KR: 'KRW', RU: 'RUB', SA: 'SAR', EG: 'EGP',
  AE: 'AED', IL: 'ILS', IR: 'IRR', BR: 'BRL', IN: 'INR', MX: 'MXN', CA: 'CAD',
}; // anything else: EUR

const NOT_TEXT = new Set(['password', 'file', 'hidden', 'checkbox', 'radio', 'submit', 'button', 'reset', 'image', 'range', 'color']);
const DATE_LIKE = new Set(['datetime-local', 'month', 'week', 'time']);
const LEAP_DAY = Date.UTC(2024, 1, 29);

/** mulberry32: tiny deterministic PRNG. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// T100: Intl constructors cost ~1 ms each; a page with thousands of fields rebuilt them per field on every step.
const FORMATS = new Map<string, ReturnType<typeof formatsFor>>();
const localeFormats = (locale: string) => FORMATS.get(locale) ?? FORMATS.set(locale, formatsFor(locale)).get(locale)!;
function formatsFor(locale: string) {
  const num = new Intl.NumberFormat(locale);
  const currency = CURRENCY[new Intl.Locale(locale).maximize().region ?? ''] ?? 'EUR';
  return {
    number: { variant: 'number-locale', value: num.format(1234567.891) },
    negative: { variant: 'number-negative', value: num.format(-1234.5) },
    currency: { variant: 'currency-locale', value: new Intl.NumberFormat(locale, { style: 'currency', currency }).format(1234.56) },
    date: { variant: 'date-locale', value: new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeZone: 'UTC' }).format(LEAP_DAY) },
    arabicDigits: { variant: 'digits-arabic-indic', value: '١٢٣٤٥٦٧٨٩٠' },
  };
}

export function inputVariants(field: UiElement, locale: string, seed: number): InputVariant[] {
  const type = field.tag.toLowerCase() === 'textarea' ? 'text' : (field.inputType ?? 'text').toLowerCase();
  if (NOT_TEXT.has(type)) return []; // password: never guess credentials; file: never upload
  const rand = rng(seed);
  const pick = (k: keyof typeof POOLS): InputVariant => ({ variant: k, value: POOLS[k][Math.floor(rand() * POOLS[k].length)] });
  const rot = Math.floor(rand() * FILLER.length);
  const filler = FILLER.slice(rot) + FILLER.slice(0, rot);
  const lengths = field.maxLength !== undefined && field.maxLength >= 0
    ? [field.maxLength - 1, field.maxLength, field.maxLength + 1].filter((n) => n >= 1)
    : [1, 64, 255, 1000];
  const byLength = lengths.map((n) => ({ variant: `length-${n}`, value: filler.repeat(Math.ceil(n / filler.length)).slice(0, n) }));

  const fmt = localeFormats(locale);
  const empty = { variant: 'empty', value: '' };
  const whitespace = { variant: 'whitespace', value: '  　\t ' };

  switch (type) {
    case 'number':
      return [empty, fmt.number, fmt.negative, fmt.arabicDigits, { variant: 'number-plain', value: '1234.56' }];
    case 'date':
      return [empty, { variant: 'date-iso', value: '2024-02-29' }, fmt.date];
    case 'email':
      return [empty, whitespace, ...byLength, { variant: 'email-ascii', value: 'user+tag@example.test' },
        { variant: 'email-idn', value: 'тест@пример.test' }, { variant: 'email-rtl', value: 'مستخدم@مثال.test' }];
    case 'tel':
      return [empty, whitespace, ...byLength, { variant: 'tel-fictional', value: '+1 555 0100' }, fmt.arabicDigits,
        { variant: 'tel-fullwidth', value: '０１２３ ４５６' }];
  }
  // shortcut: time/month/week/datetime-local only get "empty"; add typed values when the runner fills them.
  if (DATE_LIKE.has(type)) return [empty];
  return [empty, whitespace, ...byLength, pick('cjk'), pick('cyrillic'), pick('devanagari'), pick('rtl-arabic'), pick('rtl-hebrew'),
    pick('mixed-direction'), pick('combining'), pick('emoji'), pick('punctuation'), fmt.number, fmt.date, fmt.currency];
}
