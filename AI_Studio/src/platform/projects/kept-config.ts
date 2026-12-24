import { effectiveLimits, isLevel } from "../../engine/levels.js";
import { MobileTargetSchema, type MobileTarget } from "../../engine/mobile/target.js";
import { DEFAULT_JOB_OPTIONS } from "../repo.js";

/**
 * The settings a new application row keeps from the project's latest one: its API address, its phone app and its "How much to explore"
 * level with the limits saved with it. Every other new row (an import, a CI run with its own sign-in) starts from this, so a later
 * schedule, deploy run or re-run still finds the phone app and the level the project was set up with.
 */
export function keptApplicationConfig(latest: Record<string, any> | undefined, now: { apiBaseUrl?: string; mobile?: MobileTarget } = {}): Record<string, unknown> {
    const apiBaseUrl = now.apiBaseUrl ?? latest?.apiBaseUrl;
    const parsed = MobileTargetSchema.safeParse(latest?.mobile);
    const mobile = now.mobile ?? (parsed.success ? parsed.data : undefined);
    const level = isLevel(latest?.level) ? { level: latest.level, ...effectiveLimits({ level: latest.level, maxPages: latest.maxPages, maxDepth: latest.maxDepth, maxScenarios: latest.maxScenarios }) } : {};
    return { ...DEFAULT_JOB_OPTIONS, ...(apiBaseUrl ? { apiBaseUrl } : {}), ...(mobile ? { mobile } : {}), ...level };
}
