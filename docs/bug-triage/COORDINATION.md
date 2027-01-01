# Bug triage: implementation coordination

Bug triage adds an intelligence layer on top of the existing bug reports. A `Bug` stays the source of truth and is never rewritten by triage. Triage groups reports into triage issues, records duplicate and related matches, stores traceable recommendations, and keeps a history of every human decision.

## Architecture (no new services)

- **API:** a new module, `api/src/modules/triage/`, on the existing Express, Prisma and zod stack. It is mounted at `/v1/triage`, above `testingRouter` in `api/src/routes/index.ts`.
- **Errors:** the existing `AppError` shape, `{ error: { code, message, details? }, requestId }`. Validation errors are 422 `VALIDATION_ERROR`.
- **Background work:** there is no queue. A `triage_runs` row records each job. The work runs detached in the single API process, in the same way as `lib/email/dispatch.ts`, at most two runs at once, and every detached task catches its own errors (`lifecycle/runs.ts`).
  - **One run per target at a time:** per report for intake, per issue for analysis, whoever pays. A second request waits as `QUEUED` and starts when the first finishes.
  - **Stale runs:** a `RUNNING` row with no activity for ten minutes was cut off by a restart. The next time a run is scheduled, it is marked failed ("Interrupted by a restart.") and retried once. A `QUEUED` row that old with nothing running for its target is started.
- **Concurrency:** a report is placed into an issue under a per-project advisory lock (`pg_advisory_xact_lock`), the same pattern as `org-finance.service.ts`.
- **AI:** the platform has no AI provider code. AI Studio holds the AI keys. The API asks AI Studio, server to server (shared service token), to run a triage prompt on a person's own AI key: the project manager's for the automatic analysis on submission, the requester's for a manual one. AI is off unless `AI_STUDIO_INTERNAL_ORIGIN` is set. There is no fallback to a server key. Without a usable key, a run ends `BLOCKED` with AI Studio's sentence, and the deterministic results remain.
  - **Prompt versions:** the API names them (`triage-analyse/2`, `triage-compare/3` in `ai/client.ts`), and AI Studio refuses any other.
  - **Evidence:** every saved item must quote the data it was given. A compare verdict must quote the candidate it is about, and a duplicate verdict must quote the new report too; anything else is dropped. An analysis whose answer keeps nothing ends `FAILED` and stores no input hash, so the next run asks again.
  - **Re-analysis:** a new analysis supersedes every older `PROPOSED` recommendation of the issue, including kinds the new answer leaves out, so a value the AI no longer gives is cleared. `ACCEPTED` and `REJECTED` rows are never touched.

## Data (additive; existing tables unchanged)

These are the new tables:

| Table | Holds |
|---|---|
| `triage_issues` | One issue per row, scoped to a project. Severity, priority and status are set by people only. |
| `triage_issue_reports` | Report membership. `bug_id` is unique, so a report belongs to at most one issue. |
| `triage_report_profiles` | The normalised facts of a report: error signature, URLs, endpoints, stack frames, environment, evidence metadata and missing information. |
| `triage_matches` | Report-to-report matches: exact duplicate, likely duplicate, related or independent. Each carries its method, confidence, signals and review state. |
| `triage_recommendations` | AI and deterministic suggestions. Each records its kind, value, rationale, evidence, confidence, model, prompt version and review state. |
| `triage_runs` | Job records: kind, status, the requester whose key is used, and the message shown when a run is blocked or fails. |
| `triage_decisions` | An append-only history of human and system decisions. |
| `triage_recurrences` | Reopened issues, and issues reported again after a fix. |

Every table carries `project_id`. Links never cross projects.

Phase 4 (migration `20261201000000_bug_triage_p4`, also additive) adds the `TRIAGE` notification type, the `EXTERNAL_ISSUE` decision action, five nullable Jira-status columns on `bug_external_issues` and two indexes.

## Matching and priority rules

- **Report facts** (`ingest/extract.ts`): a stack frame of a minified bundle (no function name, or one of one or two letters) is not kept, and the address of a script or style file is not a page. A rule change bumps `NORMALISER_VERSION` (now 3), which rewrites the stored profiles without marking analysed reports as changed.
- **Deterministic matches** (`match/score.ts`): an error signature that is only an HTTP status ("http 500") never makes an exact duplicate. On its own it makes the pair related; with the same endpoint or page as well, a likely duplicate. An error's name without its message ("NullPointerException") also only makes the pair related on its own. "Seen in other projects" and the shared-cause links of the impact view ignore such a signature.
- **AI verdicts** (`match/ai-merge.ts`): the AI can raise a pair above what the rules said. It lowers a pair in one case: a rule-made likely duplicate that rests only on the same page, steps or component becomes related when the AI calls the pair related or independent and says why.
- **Priority** (`priority/model.ts`): the AI's severity, priority and category count at 50% confidence or more. An AI impact flag (data loss, security, blocks workflow) counts at 80% or more, or when a person accepted it, and only while the report it quotes is still in the issue. The AI's security label on a report filed without a type makes the issue Critical at 80% or more, or when a person accepted it (still not below 50%).

## Lifecycle

Issue statuses: `NEW`, `NEEDS_INFO`, `CONFIRMED`, `IN_PROGRESS`, `FIXED`, `RETESTING`, `VERIFIED`, `REOPENED`, `NOT_A_BUG` and `MERGED`.

- **Bug statuses do not change.** When a person makes a triage decision that moves the member bugs, each bug goes through the existing `changeBugStatus` transition matrix. A move the matrix refuses is skipped and reported back.
- **AI never changes** status, severity or priority.
- **The system makes only these moves:**
  - it creates an issue for a new report;
  - it attaches an exact deterministic duplicate;
  - it merges a report the AI is at least 85% sure repeats another (`mergeConfidentDuplicates`), only when both issues are `NEW`, no person has made a decision on either, and one side is a lone report, which moves;
  - it marks an issue `REOPENED` when a member bug is reopened, or when an exact duplicate arrives after a fix;
  - it marks an issue `VERIFIED` when every member bug is verified.

## Notifications

Triage notifications (`notify/`) are one notification type, `TRIAGE`, sent through the existing `createNotifications`. Its mute, e-mail preference and throttle still apply. They are sent detached, after the write has committed, so a failure never undoes a decision or a run.

- **Events and who gets them:**
  - a critical issue goes to the project's managers, the organisation's owners and the assignee;
  - new duplicates and "awaiting review" go to the managers;
  - an assignment goes to the new assignee;
  - a failed retest and a reopened issue go to the assignee, plus the managers when a test execution or a new report caused it.
- **Critical:** the event fires when the issue's severity is Critical or its priority P0. A person's value counts first, else the engine's. The title says "Critical issue" for a Critical severity and "Urgent issue" for a P0 that is not Critical.
- **After a run:** the person who started the run is not told about what it found. When the AI merged this run's report into another issue, the news is about that issue. Reports the AI merged during an analysis run count as reports that joined the issue.
- **Who is skipped** (`notify/rules.ts`):
  - the person who acted;
  - testers, `USER` accounts and deleted accounts;
  - anyone who already had the critical notice for this issue (once per return of the issue);
  - anyone who still has an unread notice about the same thing (the same event key);
  - anyone with 10 or more unread triage notices on the project, except for critical and assignment notices;
  - anyone who can no longer open the project's triage.

## Permissions

- **`triage.read` and `triage.manage`** are new policy actions in `lib/access/policy.ts`. Admins, sub-admins with `bug.read`/`bug.triage`, project managers and the customer's organisation members hold them.
- **Severity, priority, verify and merge** belong to the platform side only (admin, sub-admin, project manager), the same as bug severity today. Customers make only the status moves their bug matrix already allows.
- **An assignee must be able to open the issue:** a live, active account that passes `projectAccess` on the issue's project. Anyone else is a 422 on `assigneeId`, and the assignee picker lists only such people.
- **Testers get no triage access.** A request for more information reaches them as an ordinary bug comment.

## Ownership (Phase 1)

| Workstream | Owns |
|---|---|
| BT1 backend and data model | The Prisma schema and migration, `triage.types.ts` (the shared types), the triage routes, controller and service, the route mount, the policy and scope additions, and the `triage` reference prefix |
| BT2 ingestion | `modules/triage/ingest/` |
| BT3 AI | `modules/triage/ai/`, the `AI_STUDIO_INTERNAL_ORIGIN` setting, and the AI Studio internal triage route |
| BT4 duplicates and correlation | `modules/triage/match/` |
| BT5 integration and lifecycle | `modules/triage/lifecycle/` and the hook calls in `bugs.service.ts` |

- **Shared files have one owner each.** Anyone else asks the integrator for a change.
- **BT1 goes first.** It publishes the schema and the shared types before the other workstreams build on them.
- **There is no web UI in Phase 1.** Phase 3 names the owner of the portal navigation.

## Testing

- **Database:** a local Postgres test database. Never a shared or production one.
- **AI:** a scripted fake through `setTriageAiForTests`. No test calls a real AI provider, AI Studio or any external host.
- **Access:** access tests cover project isolation and keep testers out.
