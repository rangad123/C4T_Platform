# AI Studio integration: assessment and engine contract (prompt 75, 2026-12-19; updated prompt 76, 2026-12-20)

Status:
- **Engine side done (prompt 76).** `runScan()` is in place, cancellation and progress work, and scans are safe to run at once. Playwright is aligned to AI Studio's 1.65.0.
- **AI Studio side not started.** AI Studio (c4t-platform, `AI_Studio/`, HEAD `97935f62`) was inspected read-only, with the user's permission. Changing that repository needs a new explicit decision (CLAUDE.md: "Never touch any Crowd4Test repository").
- **Licence: not required** (the owner's decision, prompt 77). The kit still carries the third-party notices ([LICENSING_RECOMMENDATION.md](LICENSING_RECOMMENDATION.md) §1, gap G2).
- **E9 `resourceHosts` (2026-12-24, tag `aistudio-v2`).** AI Studio decision L1: files may load from any public host, pages stay on `scope` (§3.11).
- **E10 fallback pages (2026-12-25, tag `aistudio-v4`).** A page the site answered with the same document as another address of that locale (an outage or fallback page at HTTP 200) is not checked, and `scan.errors` says why (§3.12).
- **E11 time limits (2027-01-02, tag `aistudio-v5`).** A browser's time limit grows with the number of pages x locales (15 to 40 minutes), one page has at most 5 minutes, and pages with thousands of text elements are checked in seconds (§3.13).
- **Integration prompt** for Claude Code inside AI Studio: [AI_STUDIO_CLAUDE_PROMPT.md](AI_STUDIO_CLAUDE_PROMPT.md).

Evidence:
- [audit/2026-12-19/A5-integration.md](audit/2026-12-19/A5-integration.md) covers the engine side.
- [audit/2026-12-19/A7-aistudio.md](audit/2026-12-19/A7-aistudio.md) covers the AI Studio side, with file:line references.
- Its rows on `runScan`, Playwright and concurrency describe the state before prompt 76.

## 1. How AI Studio runs a testing agent

- A testing agent is a catalogue entry (`src/platform/testing-agents/agents.ts:99-205`). It turns on switches of the normal exploration job; there is no separate service.
- Jobs are claimed from a DB queue. In production (`EXECUTION_MODE=runners`), the whole engine pass runs on the user's own runner computer (`src/agent/explore-child.ts`). Model calls go back to the platform.
- The closest pattern is the **Responsive UI agent**:
  - The orchestrator calls it once (`src/engine/orchestrator.ts:1940-1948`).
  - It saves one JSON report artifact plus screenshots.
  - An outcome module reads that artifact for the UI and the report (`src/platform/agent-outcomes/responsive-ui.ts:210`).

## 2. Recommended architecture (smallest clean integration)

```
AI Studio job (localizationChecks switch)
  └─ orchestrator → src/engine/localization/index.ts (adapter, new)
        └─ runScan({ config, signal, onProgress, storageState, outDir, files? })   ← @l10n/report
              └─ launchSecureBrowser (egress proxy, scope guard) → checks → ScanReport
        └─ saves report.json (toJson) as an "l10n-report" artifact + PNG evidence from outDir/screenshots
  └─ agent-outcomes/localization.ts → report section + web view
```

- **The engine keeps** its browser launch, egress proxy, scope guard, detectors, fingerprints and lifecycle. The host must not hand it a Playwright Browser, because the security controls live in `launchSecureBrowser`.
- **AI Studio keeps** its DB, API, queue, runners, UI, model keys and quotas.
- **Phase 1 needs no LLM:** deterministic page checks only. The AI review comes in phase 2, through an injected client (E7, C14).
- **Findings stay in the artifact in phase 1,** not in AI Studio's `candidate_findings`. The two finding models are not merged until a mapping is decided.

## 3. The `runScan` contract

Source: `packages/report/src/scan.ts`, exported from `@l10n/report`. Tests: `packages/report/test/run-scan.test.ts`. The engine's own CLI (`scripts/scan-main.ts`) is a thin wrapper around the same function: there is one scanning implementation.

### 3.1 Interface

```ts
import { runScan, ConfigError, toJson, type RunScanInput, type RunScanResult, type ScanProgress, type ScanReport } from '@l10n/report';

function runScan(input: RunScanInput): Promise<RunScanResult>;
```

### 3.2 Input (`RunScanInput`)

| Field | Type | Required | Meaning |
|---|---|---|---|
| `config` | `unknown` | yes | The content of an `l10n.config.json` ([config.schema.json](../config.schema.json)). It is validated before any browser starts. |
| `outDir` | `string` | yes | Screenshots and element crops go to `outDir/screenshots`. The directory is created owner-only (0700 on POSIX). Report artifact paths are relative to it. |
| `url` | `string` | no | Overrides `config.url`. |
| `baseDir` | `string` | no | Where config-relative paths (resources, glossary, `auth.storageState`, `pseudo`) resolve. Default: the working directory. |
| `files` | `Record<string,string>` | no | In-memory project files keyed by their `baseDir`-relative POSIX path. When given, the disk is never read: resource globs are matched against the keys with `path.matchesGlob`. |
| `storageState` | `{ cookies?, origins? }` | no | Playwright sign-in state, used in every browser context. It overrides `config.auth`, and it is never copied into the report. |
| `baseline` | `Baseline` | no | A parsed baseline (`parseBaseline`) to compare against. |
| `baselinePath` | `string` | no | Names the baseline in messages and in `report.baseline.path`. Without it the path is `"(in memory)"`. |
| `updateBaseline` | `boolean` | no | Return a new baseline in `result.baseline` when the scan completes. |
| `pseudo` | `boolean` | no | Pseudo-locale mode. It writes files and runs `pseudo.build`, a shell command from the config. **The AI Studio adapter must never set it.** It is refused together with `files`. |
| `llm` | `LlmConfig \| null` | no | Model for `aiReview`. `undefined` reads `process.env` (as the CLI does); `null` means no model. |
| `ledger` | `DailyLedger` | no | The daily LLM request counter (default: the repo's `.data/llm-ledger.json`). |
| `history` | `Store` | no | Records the run in a history store (`openSqliteStore`). |
| `includeEnvironment` | `boolean` | no | Include `scan.environment` in the report: OS, Node, ICU, Chromium and busy host processes. Default `true`. Set it to `false` if the host should not report runner machine details. |
| `signal` | `AbortSignal` | no | Cancels the scan (§3.5). |
| `onProgress` | `(e: ScanProgress) => void` | no | Progress events (§3.4). An exception thrown by the listener is ignored. |

### 3.3 Output (`RunScanResult`)

```ts
interface RunScanResult {
  report: ScanReport;     // toJson / toMarkdown / toJunit / toSarif / toHtml render it; nothing is written for you
  exitCode: 0 | 1 | 2;    // 0 pass, 1 new build-failing findings, 2 execution error (same as report.verdict.exitCode)
  baseline?: Baseline;    // only with updateBaseline and a complete scan
  history?: { new: number; ongoing: number; fixed: number; recurring: number; notRechecked: number }; // only with history
}
```

The `ScanReport` (`packages/report/src/reporters.ts`) contains:
- `scan`: target, times, the resolved config (with no sign-in state), `environment`, `coverage` and `errors[]`;
- `verdict`: exitCode, result, policy and counts;
- `baseline?`: new, existing, changed, fixed and not re-checked;
- `checkedScopes[]`;
- `findings[]`: the `Finding` model plus `triage` and `baselineStatus`, with evidence paths relative to `outDir`.

### 3.4 Progress events

```ts
interface ScanProgress {
  phase: 'setup' | 'resources' | 'ai-review' | 'static' | 'static-replay' | 'explore' | 'explore-replay' | 'report';
  message?: string;  // a human-readable line (the CLI prints it to stderr)
  engine?: string; locale?: string; page?: string;
  done?: number; total?: number;
}
```

Events are emitted synchronously, in this order:
1. `setup`, in pseudo mode only.
2. `resources`, when resources are configured.
3. `ai-review`, when it runs.
4. Per engine: `static`. The first event says "launching browser"; then there is one event per page, with `done`/`total` over locales × pages, plus `locale` and `page`.
5. Per engine: `static-replay`, emitted once its browser has launched.
6. Per engine: `explore`, when it runs. It carries `total` = the action budget, and exploration itself reports no per-action progress.
7. Per engine: `explore-replay`.
8. `report`.

A phase's event means that phase has started.

### 3.5 Cancellation

- Aborting `signal` closes every browser of the scan and its egress proxy.
  - `launchSecureBrowser` receives the signal, so its contexts and pages close.
  - No new browser or page starts after the abort.
  - LLM requests in flight are aborted.
- `runScan` then **rejects with `signal.reason`**: `AbortError` for a plain `abort()`, or the caller's reason. It writes no report and no history row.
- An already-aborted signal rejects before any work starts.
- Tests check the following, with no browser process left in the OS process table and no listening proxy left: an abort during the fixed pages; an abort during exploration (the replay never starts); and a pre-aborted signal.
- Timing: the abort is seen at the next page or action boundary, and the browser close is bounded. A close still running after `CLOSE_GRACE_MS` kills the browser's process tree (Chromium).

### 3.6 Errors

| Situation | Result |
|---|---|
| Invalid config, scope or URL; unreadable or missing resource files; bad `storageState`; incompatible baseline; `pseudo` without a `pseudo` block; `aiReview` without a model | **Rejects with `ConfigError`** before any browser starts. `e.problems: string[]` lists every problem. |
| A page fails (HTTP error, navigation blocked by scope, a check error), exploration stops on a crash or session loss, or the browser crashes | **Resolves** with `exitCode: 2`; each problem is a line in `report.scan.errors`. The findings gathered so far are kept. |
| Aborted | Rejects with `signal.reason` (§3.5). |
| A bug in the engine (anything else thrown) | Rejects with that error. Browsers are closed in `finally` blocks first. |

### 3.7 Browser and resource lifecycle

- Each phase launches its own `launchSecureBrowser` (Chromium unless `config.browsers` says otherwise) and closes it in a `finally` block, so at most one browser per scan is open at a time. Each browser has its own egress proxy on `127.0.0.1:<ephemeral>`, which is closed with it.
- Nothing is shared between scans. Fingerprint identity (canonical origin, volatile query parameters) is per scan (`withPageIdentity`, AsyncLocalStorage), so **several scans can run at once in one process**. A test runs two scans with different `canonicalOrigin` values at once and gets the same fingerprints as each alone.
- Files written: only under `outDir/screenshots`, plus the history store if one is given. Report files and baselines are the caller's to write.
- No `process.exit`, no argv, no console output.

### 3.8 Dependencies and versions

| Item | Requirement |
|---|---|
| Node | ≥ 24 (native TypeScript type stripping; `node:sqlite` only when `history` is used). Tested on Node 24.19.0. |
| Playwright | **1.65.0, pinned exactly** in every engine package. It is the same version AI Studio locks, so the kit's single-copy rule (`KIT_SINGLE_COPY`) is met. Browsers: Chromium headless shell 158.0.8127.18 (r1254). Firefox and WebKit are not needed in phase 1. |
| Engine packages | `@l10n/report`, which depends on `@l10n/browser`, `checks`, `core`, `explorer`, `linguistic-ai` and `resources`. They are raw `.ts` (`"exports": "./src/index.ts"`); there is no build step. |
| Third-party runtime deps | MIT, ISC or Apache-2.0 only ([DEPENDENCY_INVENTORY.md](DEPENDENCY_INVENTORY.md), 28 packages). The bundled kit must carry the notices ([LICENSING_RECOMMENDATION.md](LICENSING_RECOMMENDATION.md), gap G2). |
| Linux reference image | `mcr.microsoft.com/playwright:v1.65.0-noble@sha256:9beb5460…` (`docker/Dockerfile`). |

### 3.9 Runner compatibility

- **Verified:**
  - Windows 11 and Linux (the Docker image above): the full suite (results in [FINAL_ACCEPTANCE_REPORT.md](FINAL_ACCEPTANCE_REPORT.md)).
  - Node ≥ 24: AI Studio already requires it.
  - Playwright 1.65.0: the same version as AI Studio.
- **Not verified:**
  - macOS runners.
  - esbuild bundling of the engine's raw `.ts` packages in `scripts/build-runner.mjs`.
  - The engine's egress proxy behind corporate proxies.
  - Launching on an installed Chrome or Edge: the engine always launches Playwright's own Chromium with its sandbox on.

### 3.10 Example (what the AI Studio adapter would do)

```ts
import { writeFile } from 'node:fs/promises';
import { runScan, ConfigError, toJson } from '@l10n/report';

export async function runLocalizationChecks(job: { url: string; locales: string[]; baselineLocale: string; outDir: string; signal: AbortSignal;
  storageState?: { cookies?: unknown[]; origins?: unknown[] }; report: (p: number, msg: string) => void }) {
  try {
    const { report, exitCode } = await runScan({
      config: {
        url: job.url, scope: [new URL(job.url).hostname], locales: job.locales, baselineLocale: job.baselineLocale,
        localeStrategy: { kind: 'path' }, pages: ['/'], explore: false, dataChangingAllowed: false,
      },
      outDir: job.outDir, signal: job.signal, includeEnvironment: false, llm: null,
      ...(job.storageState && { storageState: job.storageState }),
      onProgress: (e) => e.total && e.done !== undefined && job.report(e.done / e.total, e.message ?? `${e.phase} ${e.locale ?? ''} ${e.page ?? ''}`),
    });
    await writeFile(`${job.outDir}/report.json`, toJson(report)); // saved as the "l10n-report" artifact
    return { exitCode, findings: report.findings.length, errors: report.scan.errors };
  } catch (e) {
    if (e instanceof ConfigError) return { exitCode: 2, findings: 0, errors: e.problems }; // nothing was scanned
    throw e; // includes the abort reason
  }
}
```

### 3.11 `config.resourceHosts` (E9)

| Value | Requests the egress proxy allows | Pages |
|---|---|---|
| `"scope"` (default; also when the key is absent) | Hosts in `scope` only, checked before DNS. Unchanged from `aistudio-v1`. | `scope` (and the start origin for main frames) |
| `"any-public"` | Any host whose **every** resolved address is public unicast, on ports 80/443. An exact `allowPrivate` `ip:port` still counts only for names in `scope`. Request, byte and rate budgets are unchanged. | Main frames as before; sub-frame (iframe) documents are now checked against `scope` by the context route, because the proxy no longer does. `goto()`, `action()` and exploration's link scope stay on `scope`. |

Use it when a site loads fonts, scripts, styles, images or translation files from CDNs that are not in `scope`. The resolved config
(`report.scan.config`) carries `resourceHosts` only when it is `"any-public"`.

Security notes (also in SECURITY_REVIEW.md §16):
- **Names outside `scope` now reach the resolver.** With `"scope"`, out-of-scope names never reach DNS; with `"any-public"`, every name a
  page asks for is resolved (by the proxy, never by the browser), then refused unless every address is public. A page can therefore
  signal through DNS lookups, and fetch from (or send GET data to) any public host, as it could from a normal browser.
- **Redirect hops are not seen by the route.** An in-scope frame URL that 302s to a public host loads that document. The checks do not
  enter cross-origin frames, and a main frame that ends outside `scope` is refused by `goto()` / `action()` (`NavigationBlockedError`),
  but that one document request is made.
- The private-address guard is the same: loopback, private, link-local (metadata) and other non-public addresses are refused unless
  they are an exact `allowPrivate` entry **reached by a name in `scope`**; DNS is resolved once and the vetted IP is connected to.
  (`aistudio-v3`: in `aistudio-v2`, `allowPrivate` held for any name, so an out-of-scope name such as `admin.corp` resolving to the
  target's private `ip:port` on a runner's network was allowed.)

### 3.12 Fallback pages (E10)

A site can answer many addresses with one page and HTTP 200: an outage or maintenance page, a sign-in or consent wall, a soft 404.
(Live case: during an outage www.mozilla.org answered most `/de/...` addresses with its English "temporarily unavailable" page, so the
language check reported "declares en" on each German page and the fresh-context re-check saw it again.)

- **Signal.** After each fixed page loads, the engine takes the document's title and visible text (open shadow roots included; script,
  style and noscript text left out; whitespace collapsed) and hashes them. Within one locale, the same hash at **two or more different
  addresses** (final URL after redirects) is that site's fallback page. Exact match only; a page with no text is never one.
- **Fixed pages.** Every such page of that locale (the first one too) keeps no findings, adds no `checkedScopes` and is not counted in
  `coverage.pages`; each adds one line to `report.scan.errors`:
  `<url>: the site showed the same page ("<title>") at <other url(s)>, not this page, so it was not checked`. The scan's exit code is 2,
  as for any page that could not be checked.
- **Static replay.** A re-checked page whose fresh load shows a document that another address of the same locale showed (in that replay
  or in the fixed-page pass) reproduces nothing: its findings are `unconfirmed`, and the verification says
  `it did not reappear (the site showed the same page ("<title>") at <url>)`.
- **Not caught.** Different locales are never compared (`/de/x` and `/fr/x` showing one untranslated English page are real findings);
  a locale with one page, or a fallback page that repeats its own address in the text, is not seen.

### 3.13 Time limits (E11)

Every browser of a scan used to close after 15 minutes, whatever the number of pages. (Live case: 9 pages in 4 languages, 36 checks;
25 were done on a quiet laptop and 8 on a busy one.)

- **Per browser.** 1 minute for each unit of work, at least 15 and at most 40 minutes. The units are pages x locales for the fixed
  pages, pages with findings for the static replay, and recorded traces for the exploration replay. Exploration itself ends at its own
  `deadlineMinutes`; its browser now stays open that long (it closed at 15 minutes before).
- **Whole scan.** Without exploration, one engine uses two browsers one after the other, so a scan takes at most 80 minutes plus the
  start and close of the browsers (36 checks: 72 minutes). The caller's own job limit must leave room for that.
- **Per page.** 5 minutes, loading included. Then the page is closed, the scan goes on with a new one, and `scan.errors` says
  `<url>: it took longer than 5 minutes, so it was not checked`. In the static replay the findings of such a page are `unconfirmed`, with
  that reason.
- **At the browser's limit.** What was done before it stays. Fixed pages: as before, each page left is an entry in `scan.errors`, or
  one `scan failed: ...` line ends the pass. Static replay: pages already checked again keep their result (before, all were lost), the
  others are `unconfirmed` with the reason, and one error says how many.
- **Large pages.** The overflow check built a unique selector for every text element before it knew whether the element had a problem:
  over 9 minutes on a page with 7,700 elements, now under a second. The overflow, predictive-overflow and RTL checks also share the
  selector's candidate counts within one pass, as discovery does (T119). The findings are the same.

## 4. Readiness of the engine as a reusable capability

| Item | State | Evidence |
|---|---|---|
| CLI, JSON config, `report.json`, exit codes 0/1/2 | COMPLETE | `scripts/scan.ts`, `report/test/cli.test.ts` |
| Config validated before any browser starts | COMPLETE | `report/src/config.ts` `resolveConfig`; `run-scan.test.ts` |
| Finding model, fingerprint, lifecycle, 5 report formats | COMPLETE | `core/src/finding.ts`, `reporters.test.ts` |
| Masked screenshots that fail closed | COMPLETE | `explorer/src/evidence.ts`, `masking.test.ts` |
| **In-process `runScan()`** | **COMPLETE (prompt 76)** | `report/src/scan.ts`; the CLI is a wrapper |
| AbortSignal through the scan | COMPLETE (prompt 76) | browser launch, every phase, AI review; `run-scan.test.ts` |
| Progress callbacks | COMPLETE (prompt 76) | `onProgress` (§3.4) |
| Host-supplied project files, sign-in state, baseline, LLM config and ledger | COMPLETE (prompt 76) | `files`, `storageState`, `baseline`, `llm`, `ledger` |
| Several scans in one process | SAFE (prompt 76) | `withPageIdentity` (AsyncLocalStorage); concurrency test |
| Playwright aligned with AI Studio | COMPLETE (prompt 76) | 1.65.0 exactly, one hoisted copy |
| Installable package | PARTIAL | `private: true`, raw `.ts`; packaging is decision 2 |
| Licence | NOT REQUIRED (owner, prompt 77) | [LICENSING_RECOMMENDATION.md](LICENSING_RECOMMENDATION.md) |

## 5. Checklist

### Engine (this repository)

| # | Change | State |
|---|---|---|
| E1 | `runScan` extracted; the CLI is a wrapper | **Done** (prompt 76) |
| E2 | `signal` threaded into the browser launches, the phases and the AI review; abort tests | **Done** |
| E3 | `storageState` and project files in memory; `baseDir` / `outDir` | **Done** |
| E4 | Option to drop `scan.environment` (`includeEnvironment: false`). `scan.config` stays: it is the resolved config and carries no sign-in state | **Done** |
| E5 | Playwright aligned to 1.65.0 | **Done** |
| E6 | LICENSE, `license` fields, NOTICE | **Not required** (owner, prompt 77) |
| E7 (phase 2) | Accept an injected completion client for the AI review (today: `llm` config and `ledger` only) | Not started (phase 2) |
| E8 | Remove the process-global origin state | **Done** (per-scan identity; the old setters remain for the scripts) |
| E9 | `resourceHosts: "any-public"`: files from any public host, pages on `scope` (AI Studio decision L1; called "E4" in AI Studio's notes) | **Done** (2026-12-24, tag `aistudio-v2`; `allowPrivate` limited to `scope` names in `aistudio-v3`) |
| E10 | A page the site answered with the same document as another address of that locale is not checked, with the reason (owner-approved; called "E8" in AI Studio's notes) | **Done** (2026-12-25, tag `aistudio-v4`) |
| E11 | The browser time limit grows with the number of checks, one page has its own limit, and large pages are checked in seconds (owner-approved) | **Done** (2027-01-02, tag `aistudio-v5`) |

### AI Studio (needs explicit permission first; nothing here was changed)

| # | Change | Effort |
|---|---|---|
| C1 | `localization` agent: catalogue entry, `localizationChecks` switch, settings (`locales`, `baselineLocale`, `localeStrategy`) | 0.5 d |
| C2 | `JobOptions` / `GenerationRequest`: carry the switch and settings | 0.25 d |
| C3 | Mark the agent rule-based (no AI key needed in phase 1) | trivial |
| C4 | Preflight: at least two locales | 0.25 d |
| C5 | Adapter `src/engine/localization/index.ts` (§3.10): build the engine config with no user-supplied config, no `pseudo`, `dataChangingAllowed: false`, Chromium only; call `runScan` with the job's `AbortSignal`; map `onProgress`; upload PNGs; save `l10n-report` | 1 d |
| C6 | Orchestrator call next to the responsive checks | 0.25 d |
| C7 | Run options: crawl only, no functional plan | 0.25 d |
| C8 | Outcome module: page × locale grid, findings deduped by fingerprint | 1 d |
| C9 | Report section | 0.5-1 d |
| C10 | Web: icon, Outcome tab, Setup tab (locale picker) | 1-1.5 d |
| C11 | `l10n-report` content type (optional) | trivial |
| C12 | Dependency on `@l10n/report` (workspace or `file:` path); `build-runner.mjs` bundles the engine's `.ts` packages (`@medv/finder`'s `finder.js` included); engine licences added to `THIRD_PARTY_LICENSES.md`. Playwright needs **no** change: both sides use 1.65.0 | 0.5 d + kit check on Windows and macOS |
| C13 | Tests: catalogue, adapter against a fixture site (including cancel), outcome from a stored report | 1 d |
| C14 (phase 2) | LLM bridge to `ctx.llm` (needs E7) | 0.5 d |

Rough total for AI Studio: about 6-8 days, plus runner-kit checks on Windows and macOS. This is an estimate only.

## 6. Risks

1. **Result drift on runners.** Runners are user machines, not the pinned Docker image. Fonts and the OS change the `rtl`, `overlap` and overflow results, so the engine's benchmark numbers do not transfer.
2. **Modest held-out quality.** B-eval-spa recall is 48-56 % and precision 22-26 %, and no real site has been measured. Ship it as "findings to review", not as a gate.
3. The engine's egress proxy behind corporate proxies on runners is unverified.
4. **Fingerprint width** (32 vs 64 hex) matters if findings are later merged.
5. Untrusted page text in findings must go through AI Studio's redaction and React escaping.
6. `pseudo.build` runs a shell command from the config, so the adapter must never pass user-authored configs or `pseudo: true`.
7. The bundling of raw `.ts` packages by esbuild is untested.

## 7. Decisions needed from the user

1. **Permission to change c4t-platform/AI_Studio,** and who owns that work.
2. **Packaging:** a workspace path, a `file:` dependency, or a built package.
3. **Finding model:** artifact-only in phase 1 (recommended), or merged into `candidate_findings` now.
4. **Severity mapping** (`info` → low, or hidden) and the confidence thresholds.
5. **Engine exploration inside AI Studio:** off (AI Studio's crawl supplies the pages; recommended), or on with a small budget.
6. **Phase 2 AI review:** whether AI Studio's budgets replace the engine's own caps, and where translation files are uploaded.
7. **Private hosts:** who approves `allowPrivate` entries and private staging hosts on runners.
8. **Layout findings from non-reference runners:** whether their confidence is capped.
