/**
 * Round 10 (pipelines-1): the selector engine the vendored l10n engine registers at import works in a page when the engine is loaded
 * through tsx (the platform, the worker, the CLI and a runner started from source). Playwright evaluates a registered engine's text in
 * every page it drives; tsx's `__name(…)` wrappers in that text made every locator and snapshot of every page fail. No browser: the
 * engine's text (tests/fixtures/l10n-selector-probe.ts prints it from a tsx process) is evaluated here the way a page evaluates it, in a
 * context that has no `__name`.
 */
import { execFileSync } from "node:child_process";
import path from "node:path";
import vm from "node:vm";
import { expect, it } from "vitest";

it("the l10n-closed selector engine, registered under tsx, evaluates in a page without __name", () => {
    const out = execFileSync(path.resolve("node_modules/.bin/tsx"), ["tests/fixtures/l10n-selector-probe.ts"], { encoding: "utf8", timeout: 120_000 });
    const line = out.split("\n").find((l) => l.startsWith("SOURCE "));
    expect(line, out).toBeDefined();
    const source = JSON.parse(line!.slice("SOURCE ".length)) as string | null;
    expect(source, out).toEqual(expect.any(String));
    // What Playwright's injected script does with it: eval(`(${source})`), in a page where __name is not defined.
    const made = vm.runInNewContext(`(${source})`, {}) as { query: unknown; queryAll: (root: unknown, body: string) => unknown[] };
    expect(typeof made.query).toBe("function");
    // No closed shadow roots recorded: it matches nothing, as the engine says.
    expect(made.queryAll({ querySelectorAll: () => [] }, JSON.stringify("input"))).toEqual([]);
}, 150_000);
