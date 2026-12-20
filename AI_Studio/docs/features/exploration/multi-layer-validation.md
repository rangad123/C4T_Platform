# Checks across layers

A test that passes on the page can still leave the wrong thing behind: the API stored another value, the list misses the new record,
or the database holds a row that points at nothing. An exploration therefore checks more than what the page shows, where it can, and
says which layers it checked.

## The layers

| Layer | What is checked | Needs |
|---|---|---|
| **Page** | What the page shows and does (the browser tests). | Web tests in the run. |
| **API** | The documented answers of the API: statuses, shapes, access for each account, the documented cases. | An API document, or API calls seen while exploring. |
| **Stored data** | What a write stored, read back through the API. | **Include API tests that change data** on (Requirements tab). |
| **Database** | What a write stored, read in the database itself, and the database's keys (no row pointing at a missing one, no unique value twice). | **Include API tests that change data** on, and database checks set up ([database-checks.md](../checks/database-checks.md)). |

The checks are ordinary test steps, so they run, pass, fail and repair like any other step:

- a **kept response** (`wait` until `response` with `extract`): the answer the page's action got, kept for the steps after it;
- a **relation** (`assertResponse` with `check: "relation"`): an expression over the latest answer and the test's values, such as
  `discount == round(subtotal * 0.10)` (`src/engine/validation/relation.ts`);
- a **database check** (`assertResponse` with `check: "dbCheck"`): one of the fixed read checks, named in words
  (`src/engine/database/checks.ts`).

Two API checks read only:

- **Paging.** A list whose document gives a page size parameter (`limit`, `per_page`, `page_size`, `size`, a number) is read with a
  size of 1 and must answer at most one record; when it also documents a page or offset parameter, the next page is read and must not
  repeat the first page's record. A failure on an accepted answer is a finding (`src/engine/api/test-specs.ts`, case "paging").
- **Calls seen with credentials.** A call seen while exploring that the browser sent with a token or a cookie, and that no API document
  describes, is sent once without them. A refusal passes. A success is a low finding, "Answered without credentials: ...", to check
  whether the call is meant to be public; only a documented sign-in rule makes it a security finding.

## Checked layers

A finished exploration's page shows the line **Checked layers**, in the card "How the exploration went": each layer its tests check,
with how many tests (and, for the database, how many database checks), then each layer that was not checked and why, for example
"Database: not checked, no read-only database access is set up". The report is the job's `layer-report` artifact
(`src/engine/validation/layers.ts`, `layerReport`), returned as `layers` by `GET /api/projects/:id/jobs/:jobId/coverage`. A run from
before these checks has no such line.

## API answers the document does not list

- **Another refusal than the documented one.** A check of a documented refusal that is answered with another refusal (HTTP 422 where the
  document says 400) is a low finding, "The API document and the application disagree", and the test is never changed to expect the
  application's answer. A 401, 403 or 429 is about the caller or the rate, not the request, so the test stays a plain failure
  (`src/engine/validation/validator.ts`, `apiFinding`; the repair guard keeps every documented status, `repair.ts`, `weakensApiTest`).
- **A documented 403 on a valid call.** A valid call answered with a 403 the document lists for it is a finding to review: the account
  may lack a permission, the access rule may be too strict, or the session may have ended. The test keeps expecting a success
  (`src/engine/api/documented-status.ts`, `documentedRefusal`).

## Runners

A runner reports the capability `validationSteps: 1` when its scripts run these steps (`src/agent/capabilities.ts`). Tests that go to a
runner that does not report it run without their relation, kept-response and database steps, and the run says so in one sentence:
"Your runner is older than the checks across layers, so the relation, kept-response and database steps were left out of the tests it
ran. Download the runner again to run them." The tests themselves are not changed: the next run on a newer runner has every step.
Deploy the platform before the runner.

Database checks reach the database through a service of the run on the platform's own machine, so tests that run on a runner skip
their database steps with a note in the test's result.

## Known limits

- **Where the database checks sit.** In a test that changes data, the checks over the database's keys and stated rules run right after
  its last write, before the API checks on that answer and any read after it, so a stored-data fault fails at the database check
  (`src/engine/database/checks.ts`, `withDatabaseChecks`). A documented refusal of a repeat (HTTP 409) gets only the duplicate checks over
  the fields it sends. A record that is stored correctly but missing from a list fails at the list check: the database check before it
  passes, because the stored data is right.
- **What counts as a documented refusal of a repeat.** The duplicate, double-submit and concurrency checks expect a repeated write to be
  refused only when the document says so (`src/engine/api/stated-source.ts`, `refusesRepeat`): its 409 is described as a duplicate or
  as something that already exists ("Email already used", "already taken"), or the endpoint's summary says it acts once ("Pay a placed
  order (once)", "once per account"). A 409 about something else (out of stock, not enough funds, an empty cart) is not one, and a
  summary that says a repeat adds to what is there ("adds to the line") never is.
- **A paged list is not counted.** When the list endpoint documents a paging parameter, its length is one page, so the "one record more,
  not two" read-back is left out (`src/engine/api/workflows.ts`, `pagedList`).
- **Sign-in limit checks.** At most one a run, made only when a requirement states the limit with a number ("after 5 failed sign-ins
  ... refused"), the risky-check gate is open and the API documents a sign-up and a sign-in. The check makes a fresh account, signs in
  that many times with a wrong password, then once with the right one, and expects that last one refused: with the status the requirement
  names (a lock or rate-limit status, 423 or 429, wins; a 401 or 403 counts only when named after the limit), else any 4xx
  (`src/engine/security/functional.ts`, `rateLimitSpec`). The right password tells a limit apart from a plain wrong-password refusal.
- **Passwords in API answers.** A GET answer that holds a password, its hash or another sign-in secret becomes a check "GET <path>
  returns no password or other sign-in secret" (at most 4 from each place an answer is looked at). The answers looked at are the ones a
  written test captured and the successful GET answers the API tests received while they were validated. The API tests report field
  names only, as the API change history keeps them, so each such answer is read once more (GET, at most 4) to see the value: an empty
  or masked one ("********") holds nothing. The check is then run in the same job (`src/engine/security/functional.ts`,
  `sensitiveShapes`, `confirmShapeHits`).
- **Sign-in limit checks are recognised by their tag.** A test counts as a sign-in limit check (and needs the risky-check gate) when it
  carries the tag `rate-limiting`, as the generated check does (`src/engine/validation/risky.ts`). A hand-written test that repeats
  sign-ins without that tag runs without the gate.
- **The "fixture" gate is for test fixtures only.** The platform gives a job the gate "bench" (the benchmark's own server) or
  "authorization" (a current client authorization), never "fixture" (`src/platform/runs/job-runner.ts`, `riskyChecksGateOf`).
- **Concurrency checks are capped per run and per endpoint.** At most 3 checks a run, one per endpoint: a workflow step and the create
  endpoint of the same record can both be checked (`src/engine/api/concurrency.ts`).
- **Older runners skip risky checks with the general sentence.** A runner that predates the gate field ignores it, so its risky tests
  skip with "Not run: it sends risky writes ..." and no sentence says the runner needs updating.
