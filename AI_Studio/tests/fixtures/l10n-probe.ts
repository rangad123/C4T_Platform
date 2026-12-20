/** Runs the Localization engine once against the local two-language site and prints what it found as one JSON line (run by tsx or as the kit's bundle). */
import { runLocalizationChecks } from "../../src/engine/localization/index.js";
import { startL10nSite } from "./l10n-site.js";

const site = await startL10nSite();
try {
    const sink = { saveTextArtifact: async () => undefined, saveImageArtifact: async () => "id" };
    const r = await runLocalizationChecks({ config: { HEADLESS: true }, emit: () => undefined, llm: {} } as never, { url: site.url, paths: ["/"], settings: { locales: ["en", "de"], baselineLocale: "en", localeStrategy: "path" }, sink });
    console.log(JSON.stringify({ findings: r.findings.length, errors: r.scan.errors }));
} finally {
    await site.close();
}
