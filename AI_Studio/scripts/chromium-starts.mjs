// Proves Playwright's Chromium really works here, not only that its files exist: launch it headless, open a page, read the page back,
// close. Exits 1 with the browser's own message when any step fails (a missing system library shows up here).
// Used by the Dockerfile (the image does not build without a working browser), CI and deploy/c4t-box/deploy.sh.
//   node scripts/chromium-starts.mjs
import { chromium } from "playwright";

const MARK = "chromium-starts-ok";
const browser = await chromium.launch().catch((e) => {
    console.error(`Chromium did not start: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
});
try {
    const page = await browser.newPage();
    await page.goto(`data:text/html,<title>check</title><p id="m">${MARK}</p>`);
    const text = await page.textContent("#m");
    if (text !== MARK) throw new Error(`the page read back "${text}", not "${MARK}"`);
    console.log(`Chromium ${browser.version()} started, opened a page and read it back.`);
} catch (e) {
    console.error(`Chromium started but could not open a page: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
} finally {
    await browser.close();
}
