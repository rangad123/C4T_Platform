// Run through tsx by tests/engine/localization/l10n-selector-under-tsx-unit.test.ts: loads the localization engine as the platform does and
// prints the text Playwright will evaluate in every page for the l10n engine's `l10n-closed` selector engine. No browser.
import { selectors } from "playwright";
import "../../src/engine/localization/index.js";

// The vendored engine registers when it is imported; the registration finishes on a later turn.
await new Promise((r) => setTimeout(r, 200));
const engine = (selectors as unknown as { _selectorEngines: Array<{ name: string; source: string }> })._selectorEngines.find((e) => e.name === "l10n-closed");
console.log(`SOURCE ${JSON.stringify(engine?.source ?? null)}`);
