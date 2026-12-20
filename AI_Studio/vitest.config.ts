import { defineConfig } from "vitest/config";

export default defineConfig({
    test: {
        include: ["tests/**/*.test.ts"],
        testTimeout: 120_000,
        hookTimeout: 30_000,
        fileParallelism: false,
        // Every file outside the fast tier waits for the "browser" lock, and no file starts a browser without it.
        setupFiles: ["tests/browser-lock.setup.ts"],
        // No test downloads the embedding model: triage ranks by keywords.
        env: { TRIAGE_EMBEDDINGS: "off" },
        // The vendored l10n engine (vendor/l10n-engine) is loaded by Node itself: it imports node:sqlite, which the test transform cannot resolve.
        server: { deps: { external: [/vendor[\\/]l10n-engine/] } },
    },
});
