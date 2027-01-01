/**
 * Imported before the vendored l10n engine (./index.ts). That engine registers a selector engine for every browser of this process when
 * it is imported (vendor explorer/src/evidence.ts, `l10n-closed`), as a function. tsx (the platform's, the worker's, the CLI's and a runner
 * started from source) wraps named functions in `__name(…)`, and Playwright evaluates a registered engine's text in every page it drives,
 * where `__name` does not exist: every locator, accessibility snapshot and page.content() of every page then failed with
 * "__name is not defined" (a test built from a description saw no page). A function engine gets its own stand-in here.
 */
import { selectors } from "playwright";

const register = selectors.register.bind(selectors);
selectors.register = ((name, script, options) =>
    register(name, typeof script === "function" ? { content: `(() => { const __name = (f) => f; return (${script.toString()})(); })()` } : script, options)) as typeof selectors.register;
