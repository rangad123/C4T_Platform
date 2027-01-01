# Bug verification: findings on the run page

What exploration finds is shown inside the run's existing results, in the **Findings to check** card. There is no separate page or
tab for findings.

After each run the platform verifies the run's new candidate findings in the background: it runs the test again, 3 attempts in fresh
browsers. This is on by default; set `VERIFY_FINDINGS=false` on the server to switch it off. An Unconfirmed finding that a later run
finds again is verified again; a Flaky, Environment issue or Automation issue finding is not. A finding the attempts reproduced below
high confidence goes to Needs manual review.

Re-judging a screen-review (AI vision) finding costs about 3 image inputs per finding: the model judges each attempt's screenshot again,
never reusing the saved verdict for an identical screenshot, and these calls count in the verification job's AI usage.

## Order

1. **Confirmed**: findings whose status reads "Confirmed …", worst severity first (critical, high, medium, low).
2. **Needs manual review**: findings in that state, and confirmed findings the platform is not sure enough about (their status reads
   "Possible …, needs review"), worst severity first.
3. **The rest**, folded by state (for example "Candidate (3)", "Unconfirmed (1)", "Not a bug (2)"), closed until opened.

Within a group, captured findings come before observed-only ones, then higher confidence first.

## What each finding shows

- **Status**: the finding's state in words. "Confirmed" is shown only at high confidence: a confirmed finding below high confidence
  reads "Possible *severity* bug, needs review", and a critical or high security finding that has not been reproduced reads
  "Possible *severity* security issue, needs review" (`src/engine/findings/score.ts`, `label`). Such a finding has one sentence under
  it saying why, for example "It is confirmed, but its confidence is medium, so it reads “Possible”: only a high-confidence finding is
  labelled Confirmed."
- **Severity** as a badge, and **confidence** with how often the attempts failed the same way on one line, for example
  "High confidence · failed the same way 2 of 3 times". The reason for each level is under the finding's Evidence.
- **Steps** of its saved test, behind a disclosure, with the objective and the expected result.
- **Thumbnails** of its screenshots, each opening larger in a new tab.
- **Likely cause**, with its label (Verified, Strongly supported or Possible), only when one was found at a code location. When
  none was, nothing is said: no code source can be connected for it yet, so the line would always read the same.
- **File issue** needs a connected issue tracker; while the project has none, one line above the list points to Settings, Connections
  (for a person who may change tests).

The server works these out (`GET /api/projects/:id/candidate-findings?job=`, the `review` field of each finding), so the page has no
rule of its own.

## Actions

A person who may change tests (`ai_studio.tests.write`) sees up to four buttons, only where the finding's lifecycle allows a person
that move (`src/engine/findings/lifecycle.ts`):

- **Confirm**: from Reproduced, Unconfirmed, Needs manual review and the side states. A candidate is verified by the platform first,
  except a fixed rule's result (below), which a person may confirm at once.
- **Not a bug**: asks why; the reason is kept in the finding's history. When every finding of a test is marked so, the test counts as
  passed, with the reason, in the project report, the JUnit file, `ai-test` and its exit code, the deploy trigger's answer, the pull
  request check and a run sequence's step (`src/platform/findings/dismissed.ts`). That holds while the test's newest run passes or fails at
  the same step and check as the run the person judged; a failure anywhere else in the test fails again. Runs against a named
  environment are not covered, and the test's own status stays as it ran.
- **Split**: shown for a finding that is in a group; takes it out of the group so it is checked on its own.
- **File issue**: for a confirmed finding or one that needs manual review, to the project's first connected issue tracker. One issue
  is made per group and tracker; the row then links to it. The link belongs to the finding it was filed for (migration slot 86,
  `issue_links.finding_id`), so a second bug found by the same test is filed as its own issue ([issues.md](../integrations/issues.md)).

People who may only look see the same findings without buttons. Every control is reachable with the keyboard. A test whose finding is
Confirmed, Classified or Reported cannot be put in quarantine ([quarantine.md](quarantine.md)).

**Fixed rules' results are facts.** An accessibility rule's result, a security header, cookie, CORS, certificate or exposed-file
check, and a timing result (speed, API latency, load) are not replayed: running a fixed rule again gives the same answer. Such a
finding stays a Candidate, shows **High confidence** ("a fixed rule's result: a fact, so it needs no replay"), and offers **Confirm**
and **Not a bug** at once.

## How verification works

`src/platform/findings/verify-service.ts`, `src/engine/findings/reproduce.ts`.

- **The job.** Verification is a job of its own (mode `verify`). It never runs at the same time as another job of its project: a run
  started while a verification is queued goes first, and a queued verification waits behind any running job, another verification
  included (for example a fix check a deployment queued, [change-aware-testing.md](change-aware-testing.md)). A verification never
  stops a person from starting work: an exploration or plan (a Test Case Generation run too), an agent run, a retry of a failed
  agent run, or a test's **Run** is accepted while one is queued or running, and waits in the queue behind a verification that is already running.
- **Signed in as the run was.** The attempts start with the project's saved sign-in and read its test mailbox, as the run's tests did
  (`prepareJobSignIn`); a script that signs in by itself starts signed out. When the saved sign-in no longer works, nothing is verified
  and the job says why ("sign in again"). An attempt that started signed in is recorded as "signed in as the project's test account", never as a clean,
  signed-out state; it is judged the same way.
- **Failed the same way.** Attempts count as the same failure when they stopped at the same step, check, target and expected value; for a
  check of a value, what the page showed must match too (numbers aside), so "Loading…" after the wait is not the wrong total. A failed
  attempt after an earlier attempt that wrote to the application (an accepted POST, PUT, PATCH or DELETE) and then passed, or failed later
  than it, is that write's side effect and does not count.
- **Evidence** of each verification is kept in its own folder, `<project>/_artifacts/<test>/verify-<finding>-<run>/attempt-<n>/` (the first
  8 characters of each id). The finding's report shows the newest verification's files only. A verification job that is retried writes
  over its own files.
- **Severity** is scored again at each confirmation, from the same rules the card shows (`src/engine/findings/score.ts`): the business
  severity (the check's assessment or the journey's priority), a security check's own rating where it gives one, data integrity, the users
  affected, and availability (the application's own 5xx, or the browser or phone saying the page or app crashed). Words in the title, such
  as "account" or "order", raise nothing. No person sets it. A finding classed as an incorrect expectation (the test's expected result
  may be wrong, not the application) starts from low instead of the journey's priority.

## How findings are matched

A finding is stored once per project and fingerprint (`candidate_findings`, `src/engine/explore/finding.ts`); a later sighting with the
same fingerprint counts as seen again and keeps the finding's first run, first sighting and test.

- The fingerprint of a failed check names the check, what it points at and its **expected value**, so two checks of one alert that expect
  different texts are two findings. Duplicates are grouped on the same parts (`src/engine/findings/dedupe.ts`).
- Migration slot 85 recomputed the stored fingerprints of findings whose test still exists, so they keep matching their next sighting. It
  never merges or deletes a finding: one whose new fingerprint another finding already holds keeps its own.
- When rows of one finding are merged (slot 83), the state kept is the first in this order: Accepted risk, Fixed, Reported, Classified,
  Confirmed, Not a bug, Reproduced, Needs manual review, Flaky, Environment issue, Automation issue, Duplicate, Unconfirmed, Verification
  pending, then the unjudged states. A confirmed bug is never lost to a "Not a bug" row.
