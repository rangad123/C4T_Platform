/**
 * The script side of a `looksRight` step.
 *
 * A generated script cannot embed a model call: that would put an API key in a file people download and share. So the
 * rendered step only takes a screenshot (JPEG, viewport or element) and attaches it to the Playwright report together with
 * what the check should look for. The platform reads those attachments after the run and asks its model (see judge.ts).
 * Run anywhere else, the step still saves the screenshot, never fails, and says in the report annotations that no judgement happened.
 */
import { PAGE_FACTS_MARK } from "./verdict.js";

export const VISION_HELPER_SOURCE = String.raw`async function visionCapture(page, info, index, expected, scope) {
    await page.waitForLoadState("load");
    await page.waitForLoadState("networkidle", { timeout: 3000 }).catch(() => undefined);
    // Scroll-revealed sections shown (a picture taken without scrolling shows them as empty bands), fades finished: settleForCheck, pasted with this helper.
    await settleForCheck(page);
    const shot = { type: "jpeg", quality: 70, animations: "disabled", caret: "hide" };
    // A whole page: the visible area and the screen below it in one picture (a taller one would be shrunk past reading).
    const vp = scope ? null : page.viewportSize();
    const tall = vp ? await page.evaluate(() => document.documentElement.scrollHeight).catch(() => 0) : 0;
    const body = scope ? await scope.first().screenshot(shot)
        : vp && tall > vp.height ? await page.screenshot({ ...shot, fullPage: true, clip: { x: 0, y: 0, width: vp.width, height: Math.min(tall, 2 * vp.height) } })
        : await page.screenshot(shot);
    // Page facts for the judge (where it is, what it is called, how many script errors it logged), after the marker line verdict.ts reads.
    const rec = typeof EVIDENCE_RECORDERS !== "undefined" ? EVIDENCE_RECORDERS.get(page) : undefined;
    const facts = { path: new URL(page.url()).pathname, title: (await page.title().catch(() => "")).slice(0, 200), consoleErrors: rec ? rec.logs.filter((l) => l.type === "error" || l.type === "pageerror").length : undefined };
    await info.attach("vision-shot-" + index, { body, contentType: "image/jpeg" });
    await info.attach("vision-ask-" + index, { body: JSON.stringify({ expected: expected + "\n${PAGE_FACTS_MARK}" + JSON.stringify(facts) }), contentType: "application/json" });
    info.annotations.push({ type: "ai-judgement", description: "Screenshot saved. The AI judgement of it runs only inside the platform; this script does not judge it." });
}
`;
