/**
 * Run by tests/ci/responsive-under-tsx.test.ts through tsx, the way the platform (`npm start`, `node --import tsx`) and the runner's task
 * process load the engine. tsx (esbuild keepNames) wraps a helper declared inside page-side code in `__name(...)`, which the page does not
 * have; vitest does not, so in-process tests cannot see it. This runs the real responsive engine on PF6's fixture app and prints its
 * report as one JSON line. No AI.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../../src/config.js";
import { runResponsiveChecks } from "../../src/engine/responsive/index.js";

const APP = path.resolve(import.meta.dirname, "preflight/responsive-app");
const site = http.createServer((req, res) => {
    const p = (req.url ?? "/").split("?")[0]!.replace(/^\/+/, "") || "clean";
    const file = path.join(APP, p.endsWith(".svg") ? p : `${p}.html`);
    if (!file.startsWith(APP) || !fs.existsSync(file)) return (res.writeHead(404), res.end());
    res.writeHead(200, { "content-type": file.endsWith(".svg") ? "image/svg+xml" : "text/html" });
    res.end(fs.readFileSync(file));
});
await new Promise<void>((r) => site.listen(0, "localhost", r));
const port = (site.address() as { port: number }).port;
const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "responsive-probe-"));
const noAi = new Proxy({}, { get: (_t, k) => (k === "modelName" ? "none" : k === "usage" ? { inputTokens: 0, outputTokens: 0 } : () => Promise.reject(new Error("no AI in the probe"))) });
try {
    const report = await runResponsiveChecks({ config: loadConfig({ DATA_DIR: tmp } as never), llm: noAi, emit: () => undefined, signal: new AbortController().signal } as never, {
        baseUrl: `http://localhost:${port}`,
        paths: ["/breakpoint", "/overflow", "/modal"],
        headless: true,
        viewports: ["mobile-s", "mobile-m", "laptop"],
        sink: { saveTextArtifact: async () => undefined, saveImageArtifact: async (_k: "screenshot", name: string) => name },
    });
    console.log(`PROBE ${JSON.stringify(report)}`);
} finally {
    site.close();
    fs.rmSync(tmp, { recursive: true, force: true });
}
