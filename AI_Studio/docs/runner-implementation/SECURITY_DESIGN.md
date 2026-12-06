# Security design

What the runner design protects, from whom, how, where each control is enforced, and what it does not protect against.

- Describes the code as it is. Controls are marked **Built** (in the tree, with the tests named in section 8) or **Not built**. Nothing here was checked on a real Windows or Mac computer (`MANUAL_VERIFICATION.md`). Line numbers in references are indicative; file and function names are the stable part.
- Related: `JOB_EXECUTION_LIFECYCLE.md`, `RUNNER_ARCHITECTURE.md`, `AGENT_COMMUNICATION_PROTOCOL.md`. Round history is in `archive/`.

## 0. The model

- **One runner per person.** A person sets it up once in Settings, Your runner, and it takes every run, schedule, recording and phone session they start, in every project where they may run tests. There is no runner picker, no team runner, no shared runner and no project runner. Setting up a computer again replaces the person's earlier credential (at most one per person: `agent_tokens.owner_id` is unique).
- **A run is its owner's:** the person who started it; a schedule's or deploy trigger's: the person who made it; on an open server: the server's one owner (`"open"`). Only that person's runner is offered it, and the claim checks the owner again. A run with no owner (the shared access key, an orphaned schedule or trigger) is refused.
- **The owner's switches** decide what their runner may do: code scripts (on by default), private and local addresses (off), a connected real phone (off: emulators only). They are checked on the platform when a task is offered and again on the runner.
- **Every runner from before migration 57** (team, shared, project and personal alike) was deleted with its credential, codes, reservations and settings (RUNNER_ARCHITECTURE.md, "The runner reset"). Such a runner's credential is now unknown: 404 with a sentence telling the person to download the new runner (the runner stops, exit code 3).
- **Admins** (platform admins holding `ai_studio.runners.manage`) can see every person's runner and remove one, for a lost laptop. They cannot change another person's switches.

## 1. What is protected

| Asset | Where it lives | Who must never get it |
|---|---|---|
| A project's test accounts: passwords, TOTP secrets, API tokens, saved sign-in sessions | encrypted in the platform's database; decrypted only for a run; sent to the runner that runs it | other organisations, other projects' runners, anyone without access to the project, logs and events |
| The application's data seen by tests: responses, screenshots, traces, videos | the runner while it runs; then the platform's store | people without access to the project |
| Runner credentials (`aitg_…`) and enrollment codes (`aite_…`) | the runner's computer; only their SHA-256 hashes on the platform | everyone except that runner; the test code it runs |
| Platform secrets: `SECRET_KEY`, AI provider keys, database and storage credentials | the platform host only | every runner and every test process |
| The runner owner's computer: files, other programs, local network | the tester's or customer's machine | the platform, other people's test code, test code from a project the owner did not agree to |
| The update channel | the platform's `dist/runner` files, the deploy pipeline and the signing key | anyone who could make every runner run their code |

## 2. Trust boundaries

```
  person's browser ──HTTPS + session──▶ API process (trusted) ──▶ database, object store, SECRET_KEY
                                            ▲
            ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ┼ ─ ─ ─  boundary 1: the runner is untrusted
                                            │ HTTPS, outbound only, bearer credential
                                     runner agent (owner's OS user)
                                            │ fork, allow-listed environment, IPC
            ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ┼ ─ ─ ─  boundary 2: test code is less trusted than the agent
                                     test process (same OS user)
                                            │ HTTP(S) from the owner's network (through the address guard when private addresses are off)
            ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ┼ ─ ─ ─  boundary 3: the application and the network are untrusted
                                     application under test, local network

  signing key (Actions secret) ──signed manifest──▶ platform ──update files──▶ runner     boundary 4: the update channel
```

1. **Platform and runner.** The platform treats every message from a runner as untrusted input, and the runner installs no update unless it carries a signature made with a key pinned in the runner. The runner only calls out; it opens no listening port.
2. **Agent and test process.** The test process gets the run's accounts, but not the runner credential or the agent's settings. Both run as the same OS user, so this boundary is thin (see Limitations).
3. **Test process and the world.** Tests reach the customer's application from the owner's network. Responses come back as evidence. A runner that refuses private addresses checks every request of the test browser (section 3, T9).
4. **Update channel.** The bytes the runner runs next come from the platform, and must carry an Ed25519 signature made outside the platform.

## 3. Threat model

Each threat names the controls that answer it. Section 4 says where each control is enforced.

### T1. A runner is malicious or modified
A runner could send forged results, oversized or crafted bodies, path tricks in file names, or try to read tasks it was never given.
- Every body is checked against a bounded zod schema, with size caps (C9). File names are safe names; paths are built by the server (C8).
- A runner can act only on tasks it claimed, and only on the current attempt (C6), only in projects granted to it or, for a personal runner, only on its owner's tasks (C5, C11).
- Results, errors, heartbeat lines and live events are scrubbed of the run's secrets before they are stored (C14); unknown test ids are dropped and evidence is parsed again.
- Artifact kinds are an enum and are served with a fixed content type per kind. The live picture route serves only PNG or JPEG files of a task of that run of that project.
- **What remains:** a malicious runner can still report false verdicts for the tasks it was given. Results from a runner are as trustworthy as the computer that ran them.

### T2. A credential or enrollment code is stolen or copied
- Credentials are 256-bit random, stored on the platform only as SHA-256 and compared in constant time (C1). Revoking one stops it on the next poll turn (C3).
- No download carries a credential, only a single-use enrollment code that expires in 30 minutes (C2). The credential is kept in the OS store (C17), bound to the first install id that used it (C18), and rotated every 30 days (C4). *Built.*
- **What remains:** a person who gets a download within its 30 minutes, before its owner uses it, can enroll a runner as that owner. It would take only the owner's runs, and it retires the owner's earlier runner, which the owner notices. Settings shows the runner and its computer, and the owner can remove it. A program running as the owner's OS user can read the credential and the install id together (Limitations). No route makes a long-lived credential: the only way to one is trading a one-time code (`--token`/`runner.token` still work for a credential someone already has, for development).

### T3. A runner reaches another person's or project's work
- A person's runner takes only its owner's runs (a schedule's "Run now" belongs to the person who clicked it) and runs of schedules and deploy triggers its owner made, in projects the owner can still open with `ai_studio.tests.run`. It is checked when a task is offered (`queuedOfOwner`, `personalMayTake`) and again inside the claim (`agent_tasks.owner_id`) (C11). Another person's runner or session id answers 404. *Built.*
- **What remains:** an owner losing access does not stop a test run already going; the next offer is refused. A runner whose owner is no longer active is told `shutdown` in its next heartbeat answer. Recordings, live sessions and phone sessions end within one heartbeat (T13).

### T4. A person's own computer receives the project's test accounts
This is by design. A run needs the accounts, and the run happens on that computer.
- The accounts go only to the child test process's environment and are never written to disk by the runner; the durable result file holds the masked runs, never the task's credentials (`src/agent/outbox.ts`). They are masked in the runner's log and in results (C14). *Built.*
- **What remains:** the computer's owner can read those accounts while a run is going: from the test process, a trace, the browser, or a code script. The website keeps secrets write-only, but this path does not. Who may run a project's tests (`ai_studio.tests.run`) is the control.

### T5. Code scripts on a runner
Hand-written, imported and Git scripts run code that someone in the project wrote, on the runner's computer, with that OS user's rights.
- The owner's switch, `agent_tokens.allow_code_scripts`: on by default, changed in Settings (`PATCH /api/me/runner { switches: { codeScripts } }`). It is checked when a task is offered (`mayRunCodeScripts`, `src/platform/agent-services.ts`) and again by the runner, which gets the switch in the hello answer (`runner.customScripts`) and changes in the heartbeat answer (`config`). Code-script tasks go only to a runner that reports `capabilities.runnerSwitches`. The runner's old `--allow-custom-scripts` flag no longer widens anything for a person's runner. *Built.*
- The static guard checks each script before it runs (`src/engine/custom/guard.ts`); it says itself that it is not a security boundary.
- The Run panel says before Start when a run with code scripts goes to the person's own computer. *Built.*
- **What remains:** a code script written by **another** member of the project runs on the owner's computer with the owner's rights, for the owner's own runs. It can read the owner's files and the runner credential. The owner's switch is the control. The guard catches accidents and obvious reaches; it does not stop a determined author.

### T6. Shared machines
- **A computer with several OS users:** the credential store protects the credential from the other users (C17). *Built (Linux file store run; Windows and macOS not run).*
- **One person, several projects:** every project's tests run as the same OS user. With more than one job at a time, two projects' tests run side by side and can read each other's task folder. The default is one job at a time.

### T7. The update channel
- The deploy signs the update manifest (version, a sequence number, every file and part with size and SHA-256) with Ed25519, using a private key that lives only in the Actions secret `RUNNER_UPDATE_SIGNING_KEY`, in a job that installs no npm package (`scripts/sign-runner-update.mjs`, `sign-runner-update` in the deploy workflow). The platform offers an update only when its bundle is signed with a trusted key and every file matches the manifest (`src/platform/runner-update.ts`). The runner checks the signature against the keys pinned in its own bundle (`PINNED_UPDATE_KEYS`, `src/agent/update-keys.ts`), that every offered file is in the manifest, and that the sequence is newer than its own, before it downloads anything (`src/agent/updater.ts`, `src/agent-protocol/update-manifest.ts`). On a failed check it keeps running, reports `update.state: "needs-manual"`, and the Runners page says a new version can be downloaded. New test tools come only from `npm ci --ignore-scripts` with the signed lock file. *Built.*
- **What remains:** `PINNED_UPDATE_KEYS` is empty until the owner makes the key pair, so today no runner updates itself. Runners installed before this round still check only SHA-256, so the first signed update reaches them through the old check. Anyone who can run the release workflow with the secret can sign an update. Key rotation is by hand, and a runner that never updates past a leaked key keeps trusting it.

### T8. Downloads and installers
- Downloads carry `runner.enroll` (a 30-minute single-use code, file mode 0600); the agent trades it at first contact and deletes the file. A download that cannot be built uses up its code. `runner.token` remains only as a test seam and in kits downloaded before this round. *Built.*
- The Windows installer checks the Node.js it downloads against `SHASUMS256.txt` from the same nodejs.org, over HTTPS only, and guards against zip-slip; the Mac app does the same check with `shasum -a 256`. *Built before this round.*
- OS code signing: the deploy workflow signs `AITestingRunnerSetup.exe` (Authenticode) and the Mac app and package (Developer ID, notarisation, stapling) only when their secrets exist, and says in the log when they do not. No certificate exists, so installers are unsigned: Windows SmartScreen says "unknown publisher" and macOS Gatekeeper blocks the app until the person allows it. The pages say so. *Signing steps built; certificates not bought.*

### T9. Tests reach private and local addresses on the runner's network
An API test on someone's laptop could call `localhost`, the home or office network, or `169.254.169.254`, and the response would come back as evidence.
- Every step's address is checked when it runs (`src/engine/spec/run-address.ts`); with `BLOCK_PRIVATE_TARGETS=true` nothing but the application's own site may be loopback, private or link-local. *Built before this round.*
- A personal runner refuses private addresses by default; its owner can allow them (`agent_tokens.allow_private_targets`, `PATCH /api/runners/:runnerId { privateAddresses }`). Team runners allow them, as before. The platform does not offer a task whose site or API address is a private literal address to a runner that refuses them (`targetAllowed`). *Built.*
- On the runner (`src/agent/address-guard.ts`): a runner that refuses private addresses looks up the run's addresses (site, API, every web address of the environment) on its own network before the run or recording starts, and refuses a private, loopback or link-local one with a sentence (protocol 2: a reject with reason `private-target`). The test browser and the tests' API calls then go through the address guard (`src/engine/discovery/guard-proxy.ts`) started inside the agent, which checks every request, frame and redirect hop and connects to the address it checked. Recordings and live sessions use the same guard. Generated scripts also get `BLOCK_PRIVATE_TARGETS=true`. *Built; tested with Chromium in `tests/runner-address-guard.test.ts`.*

### T10. Secrets in logs, events, results and evidence
- The platform scrubs the run's secrets from job events, results, heartbeat lines (before they are stored on the task) and live events; the agent masks them in its own log; recording and phone-session pushes use the same scrub. Both sides mask the forms text usually carries a secret in: URL-encoded, `+` for spaces, form-encoded as a browser sends a form (`! ' ( ) ~` escaped too), the strict RFC 3986 form, lower-case hex, JSON-escaped, `encodeURI`'s form and the base64 of a Basic sign-in's `user:password` (`src/agent-protocol/secret-variants.ts`) (C14). *Built.*
- A failure trace keeps what was typed into the page and what the browser sent: a check of a real Playwright trace found the password in the action log (the `fill` call, its title and log), the page snapshot's field value, the network log (form body, `Authorization` header, echoed headers), response bodies and the error-context attachment. Round 40: every text part of a trace is masked with the run's secrets in the forms a trace carries them (exact, URL-encoded, form-encoded, RFC 3986, lower-case hex, JSON-escaped once and twice, HTML-escaped, base64, Basic sign-in, saved sign-in values, environment variables named like a secret) on the computer that ran the test, before upload (`src/agent/task-runner.ts`) or before a platform run stores it (`engine/validation/runner.ts`, `mobile-runner.ts`), and again when the platform takes a runner's result (`agent-services.ts`, `collect`; this covers older runners, and on an object store other than local disk the task's own copy is replaced, or deleted when that write fails). Masking is one pass (a secret such as `hidden` is masked like any other); a value made only of digits becomes 9s, so the trace's JSON still parses (a secret such as `-1234`, `12.50`, `true` or `null` can still break one JSON line). A masked resource is renamed to the sha1 of its cleaned content and every reference to it is rewritten, because Playwright's name (the sha1 of the original) would let anyone with the trace test a guessed password with one hash; references to the trace's own parts are set aside while masking, so a short secret inside a sha1 does not break them. A trace with a secret in a part that is not text, one beyond the limits (64 MB a part, 256 MB in all), or one whose parts unpack to other sizes or checksums than they declare, is not sent and not kept, and the run's events say so (`src/engine/evidence/trace-scrub.ts`). The platform does this work without blocking its one API process: unpacking and packing run on node:zlib's thread pool and the masking yields every few milliseconds (a 60 MB-text trace: event loop blocked 4.0 s before, longest pause 71 ms after). Screenshots and videos are pictures and are not masked: a password field is drawn as dots. *Built; tested in `tests/trace-scrub-unit.test.ts`, `tests/runner-trace-secrets.test.ts` (a real Chromium form sign-in with `! ' ( ) ~` in the password, checked by a decoder that does not reuse the cleaner's forms, with no original sha1 left and Playwright's own trace loader reading the result), `tests/secret-leak.test.ts`.*

### T11. Abuse of the agent routes
- Agent routes are an anchored allow-list; anything else needs a person's session or API key (C7). Body caps: JSON 2 MB, result 8 MB, pushes 1 MB, at most 100 live events per request; uploads 64 MB per file, 512 MB and 300 files per task, reserved while an upload streams so parallel uploads cannot pass them together; nginx 100 MB per request. Hello and rotate are limited to 60 a minute per credential, other requests to 9,000. Live events are capped per attempt (`LIVE_EVENTS_MAX`, 5,000 events, or `LIVE_EVENT_BYTES_MAX`, 5 MB); past that one note is kept and the rest dropped, and the final result still has everything. *Built.*
- `POST /api/agent/enroll` takes no credential (the code in the body is the credential, and an `Authorization` header is refused) and is limited per address and per code. *Built.*
- **Not built:** a per-address limit before the credential lookup on the other agent routes. Guessing a 256-bit credential is hopeless, so this is a cheap denial-of-service surface only.

### T12. People on the website
- Anyone with `ai_studio.tests.run` in at least one project may set up their own runner (`mayHaveRunner`). Only the owner may change its switches or name; the owner and admins may remove it (`seesEveryRunner`: platform admins with `ai_studio.runners.manage`, one rule for the route and the page). The shared access key has no runner. Every route is in `ROUTE_PERMISSIONS`; runner and enrollment ids of another person answer 404. *Built.*

### T13. Recordings, live sessions and phone sessions on a person's own computer
- A personal runner hosts a recording, a live session or a phone session only for its owner. It opens on the caller's own runner (`sessionHosts`, `ownHostFor`, `src/platform/agent-record.ts`); another person's computer by id answers 404. The task is offered only to the machine it was started on, only when its owner started it and may still run the project's tests (`offerSession`); the claim checks the owner too. Every route of such a session answers 404 to anyone but its starter, the access key included. *Built.*
- On every heartbeat of a session (any runner) the platform checks that its starter is still active and may still run the project's tests; also that the computer was not retired. If not, the session ends with a sentence (`sessionAccessProblem`). *Built.*
- A real phone plugged into a personal runner is used only when its owner turns on "Use my connected phone" (`agent_tokens.allow_real_phone`, off by default); otherwise emulators only. On a real phone the runner removes the app the session installed. Phone test runs follow the same switch: the run task says `realPhone: false` (`WireMobile`), the runner then never picks or asks that phone (`mobile/device/choose.ts`), and routing counts only its emulators (`capabilityProblem`). A runner that does not report `capabilities.realPhoneRuns` (older ones drop the field) gets no phone run or phone exploration while a phone is plugged in and the switch is off (`oldRunnerPhoneProblem`). An exploration's check run of the tests it made is held to the same switch (`src/agent/explore-child.ts`). *Built.*

## 4. Controls and where they are enforced

| # | Control | Enforced in | Status |
|---|---|---|---|
| C1 | Credential `aitg_` + 32 random bytes; stored as SHA-256 and a 4-character hint; constant-time compare; unknown (removed, replaced, or from before the reset) → 404 with `RUNNER_TOKEN_GONE`, missing or malformed → 401 | `src/platform/agent-store.ts` (`hashToken`, `findToken`), `AgentService.authenticate`, `agent-routing.ts` | Built |
| C2 | Enrollment code `aite_` + 32 random bytes, stored as SHA-256, single use, 30 minutes (`ENROLLMENT_TTL_MS`), made by `POST /api/me/runner/download`; traded at `POST /api/agent/enroll`; 410 when expired or used, 404 when unknown, 429 when rate-limited; the same install id may ask again while the code is valid and the first credential was never used | `routes/runner-kits.ts`, `routes/agents.ts`, `AgentService.enroll`, `AgentStore.redeemEnrollment` | Built |
| C3 | Revocation: "Remove this computer" in Settings, or an admin's remove; an open poll ends on its next turn; the agent exits with code 3; a protocol-2 agent is told `shutdown`; the Mac loop stops until the next sign-in | `agent-store.ts`, `routes/agents.ts`, `src/agent/client.ts`, `shutdownWanted`, `runner-setup.sh` | Built |
| C4 | Rotation after 30 days (`ROTATE_AFTER_MS`, hello says `rotate: true`) and on request; the old credential works until the new one is first used, at most 24 h (`ROTATION_GRACE_MS`); a runner that stays connected checks once a day | `POST /api/agent/rotate`, `AgentStore.rotateToken`, `src/agent/agent.ts` (`rotateCredential`) | Built |
| C5 | One runner per person: `agent_tokens.owner_id` is unique; a new set-up replaces the person's earlier credential in the same transaction as the code is used; "Remove this computer" deletes it | `AgentStore.createPersonalToken`, `AgentStore.redeemEnrollment`, `AgentStore.retire` | Built |
| C6 | Task ownership and fencing: heartbeat, download, upload, result, events, recording and device messages only from the runner that claimed the task and, for protocol 2, only for the current attempt (409 `superseded`) | `ownedTask`, `assertAttempt`, `agent-services.ts` | Built |
| C7 | Agent routes: an exact, anchored allow-list skips the API key; one hook authenticates the bearer for the whole scope; the API key never stands in for a runner credential; enroll is the one route without a bearer | `agent-routing.ts` (`ROUTES`), `routes/agents.ts`, `auth/access.ts` | Built |
| C8 | Safe names and paths: uploads anchored at `<project>/_agent/<task>/out/<name>`; downloads only of the task's registered files; the agent's task folder through `resolveInside` + `sanitizeName` | `agent-services.ts` (`uploadTarget`, `downloadable`), `agent-routing.ts`, `src/agent/task-runner.ts` | Built before this round |
| C9 | Validation: zod schemas with bounded strings and arrays on both sides; body caps; agent concurrency capped 1–8 | `src/agent-protocol/schema.ts`, `routes/agents.ts`, `src/agent/client.ts` | Built |
| C10 | Transport: HTTPS through nginx and certbot; the agent refuses public `http://` unless `--allow-insecure`; never follows a redirect; outbound only | `deploy/c4t-box/nginx-site.conf`, `src/agent/config.ts`, `client.ts` | Built before this round |
| C11 | Runner eligibility: owner's runs and owner's schedules and triggers only (`jobOwnerId`), owner still has `tests.run`; checked at offer and in the claim (`agent_tasks.owner_id`) | `agent-services.ts` (`assertJobAllowed`, `offerTo`, `personalMayTake`), `agent-store.ts` (`claimFor`, `queuedOfOwner`) | Built |
| C12 | Up-front refusals: a person's run is refused when their runner is not set up, offline or cannot run it, with the same sentences `GET /api/me/runner` shows in `can` | `assertJobAllowed`, `cannotRunSentence` (`agent-services.ts`), `routes/runners.ts` | Built |
| C13 | Code-script rule: the owner's switch `allow_code_scripts` (on by default); checked at offer and by the runner | `mayRunCodeScripts`, `runnerSwitches` (`agent-services.ts`), `src/agent/task-runner.ts` | Built |
| C14 | Secret masking: server `scrubSecrets` on events, heartbeat lines, live events and results; agent log masking with the run's secrets; evidence masking; encoded forms | `agent-routing.ts`, `src/agent/log.ts`, `src/agent/mapping.ts`, `src/agent-protocol/secret-variants.ts`, `engine/evidence/capture.ts` | Built |
| C15 | Encryption at rest: task payloads and results AES-256-GCM with `SECRET_KEY` | `src/platform/secrets.ts`, `agent-services.ts` | Built before this round |
| C16 | No platform secret reaches a runner: the offer carries the project's run settings and accounts only; the test process gets an allow-listed environment without the runner credential; the agent hides its arguments from the process list | `schema.ts`, `engine/validation/runner.ts`, `src/agent/task-process.ts`, `src/agent/index.ts` | Built before this round |
| C17 | Credential store: Windows `runner.credential` protected with DPAPI (CurrentUser); macOS login Keychain (service "Crowd4Test AI Studio runner", the token on stdin); Linux `runner.credential` 0600; folder from `AITP_CREDENTIAL_DIR`; `--forget-credential` on uninstall | `src/agent/credential-store.ts`, `src/agent/credential-store-os.ts` | Built (Linux run for real; Windows and macOS commands unit-tested only) |
| C18 | Machine binding: a credential is bound to the first install id (`runner.machine`) it is used with; another install id, or none for a credential made with a code, is refused and recorded in Activity (`runner-refused`) | `AgentService.hello`, `MachineRefused`, `routes/agents.ts` | Built |
| C19 | Integrity of task files: size and SHA-256 from the offer, checked before use; content-addressed cache | `src/agent/file-cache.ts` | Built before this round |
| C20 | Signed updates: Ed25519 over the manifest's exact bytes, pinned public keys, a sequence that only goes up, every file and part checked before use; nothing offered without a valid signature | `src/agent/updater.ts`, `src/agent/update-keys.ts`, `src/agent-protocol/update-manifest.ts`, `src/platform/runner-update.ts`, `scripts/sign-runner-update.mjs` | Built; no key pinned yet |
| C21 | Process cleanup and limits: one process tree per task, killed on cancel and timeout; the child exits when the agent goes; watchdog; per-task folder removed after; graceful stop on SIGTERM, SIGINT or `stop.request` | `src/agent/task-process.ts`, `task-child.ts`, `task-runner.ts`, `src/agent/stop-file.ts` | Built |
| C22 | Address guard: at each step (`BLOCK_PRIVATE_TARGETS`); at offer for a runner that refuses private addresses; on the runner before the run and for every browser request | `engine/spec/run-address.ts`, `targetAllowed` (`agent-services.ts`), `src/agent/address-guard.ts`, `engine/discovery/guard-proxy.ts` | Built |
| C23 | Artifact access for people: scoped by object to project; live pictures only of a task of that run of that project | `auth/project-scope.ts`, `routes/agents.ts` (`runner-files`) | Built |
| C24 | Nothing runs on the hosted server: in `runners` mode jobs that need the server's browser are refused when made; the dispatch worker takes only runner jobs; the server's browser launch and local script executor throw `SERVER_RUN_REFUSED` and count the attempt. The one exception is the report PDF (the platform's own static page, scripts off) | `src/platform/runner-only.ts` (`assertRunsOnRunner`), `Repo.createJob`, `Worker.dispatch`, `engine/frameworks/executor.ts` (`refuseLocalExecution`) | Built |
| C25 | Sessions only on, and for, the caller's own runner; sessions end when their starter loses access | `agent-record.ts` (`sessionHosts`, `ownHostFor`), `agent-services.ts` (`offerSession`, `sessionAccessProblem`), the recorder and phone routes | Built |

## 5. Credential lifecycle

1. **Enrollment code.** Made with each download in Settings, Your runner (`POST /api/me/runner/download`) and embedded in it as `runner.enroll`. 30 minutes, single use, stored as SHA-256. The page follows it with `GET /api/me/runner/enrollments/:id` (its owner only). *Built.*
2. **First contact.** The agent sends the code with its name and install id to `POST /api/agent/enroll` and gets its credential once (`{ token, runnerId, kind }`). It saves it in the OS store and deletes the code file. Activity records `runner-enrolled`; the code and the credential are never logged. *Built.*
3. **Use.** The credential travels only in the `Authorization` header, is registered with the log masking, and is not given to test processes. *Built.*
4. **Rotation.** After 30 days, and when hello says so. The old one works until the new one is first used, at most 24 h; asking again with the old one replaces an unused new one, so a lost answer cannot lock the runner out. *Built.*
5. **Revocation.** "Remove this computer" in Settings, an admin's remove, or setting up the runner again (the earlier credential is retired). *Built.*
6. **Uninstall.** The installer runs the agent with `--forget-credential`, then removes what it created. *Built (not run on Windows or macOS).*
7. **Old installs.** A runner with an existing `runner.token`, or a token given by hand (`--token`, `--token-file`, `AITP_AGENT_TOKEN`), keeps working. It sends no install id, so it is not bound, and a protocol-1 agent ignores `rotate`. *Built (kept working by design).*

## 6. Audit logging

- Every non-GET request by a person goes to Activity. Kit downloads log the credential or enrollment id and hint, never the secret. The request log keeps method and URL only. *Built.*
- `created_by` on every credential and enrollment code; Activity entries `runner-enrolled` (a runner connected with its code), `runner-refused` (a credential used from another computer), `runner-credential-rotated` (a new credential), `runner-personal-switched` (the project switch), `runner-switches-changed` and `runner-renamed`, and the update events. *Built.*
- *Not built:* an audit entry for refused or revoked credential attempts in general, or the address a runner connects from (except in the `runner-refused` sentence).

## 7. Limitations

These are true of the design as built. They are not bugs to be fixed this round.

- **Nothing has been verified on a real Windows or Mac computer yet.** The installers, the background start at sign-in, the DPAPI and Keychain stores, the graceful stop on Windows, the `.pkg` and signing have run only as unit tests, under bash and dash with stubs, or not at all (the Windows installer's C# changes were not compiled on the build machine). See `MANUAL_VERIFICATION.md`.
- **Tests run as the runner's OS user.** Anything the runner can read, a test can read: the credential (through the same DPAPI call or Keychain command the runner uses, or the 0600 file on Linux), the install id, the file cache, the person's own files. The credential store protects against **other OS users** and against a **copied disk**. It does **not** protect against programs running as the same user, and it does not stop a code script.
- **No OS sandbox.** There is no container, separate low-privilege user, or CPU, memory or disk limit on the test process. Time limits and process-tree cleanup are the only resource controls. Disk space is checked once at start (at least 1 GB), not per task.
- **DPAPI (Windows).** Any process of the same user can decrypt a CurrentUser blob. A domain or Microsoft account password reset by an administrator can make the blob unreadable; the runner then needs a new enrollment code. Not tested on a real Windows computer.
- **Keychain (macOS).** An item stored with the `security` command can be read back by any program of the same user that runs the same command while the login keychain is not locked. If the keychain is locked, the runner cannot read its credential until it is opened again. Not tested on a real Mac.
- **Linux.** The credential is a 0600 file, not encrypted. This protects only against other users.
- **Failure traces and videos.** Traces are masked by known value (T10): a value the test made itself (a one-time code, a password kept in a code script's source), a secret transformed another way, and anything inside a compressed part the application served are not found. Screenshots and videos are pictures: a password field is drawn as dots, but a secret shown as text, or typed into a field that is not a password field, stays visible. Traces stored before round 40 are not changed. While a run is going the trace is on the runner's disk unmasked (the test process wrote it), in the owner-only run folder.
- **What a test can reach on its runner.** The test process gets an allow-listed environment (no runner credential, enrollment code or platform key; `childEnvFrom` in `src/agent/task-process.ts`; a proxy address with a password in it is passed on, because tests need it). The run folders, the file cache and kept results are readable by the runner's OS user only (0700 on macOS and Linux; `restrictToOwner` in `src/agent/agent.ts`; Windows relies on the profile folder's permissions). Within the same OS user nothing is separated: a code script can read other tasks' folders while they exist, the file cache, the outbox, the credential through the OS store, and the person's own files.
- **Code scripts can open their own connections.** A code script (hand-written, imported, Git) can open connections without the runner's address guard (`fetch`, sockets, a request context without the proxy, `test.use({ proxy })`) and reach the computer's own network. Only generated scripts, the test browser and the tests' API calls are held by it. Traffic outside the browser's proxy (WebRTC over UDP) and Android, iOS and Windows desktop tests are not covered. Firefox and WebKit runs through the guard were not tested. A runner started with `--proxy-tests` refuses such runs instead.
- **Older runners and private addresses.** A runner that does not report `runnerSwitches` gets no code-script task that depends on a switch; its private-address rule is only the platform's check of the run's literal addresses when the task is offered.
- **Unsigned installers.** No Windows code-signing certificate or Apple Developer ID exists yet. People must click past SmartScreen and Gatekeeper, and cannot check the publisher. The download comes over HTTPS from the signed-in platform; that is the only assurance.
- **The update signing key must be created by the owner.** Until it is made, pinned in `src/agent/update-keys.ts` and set as `RUNNER_UPDATE_SIGNING_KEY`, no runner updates itself. Runners from before this round accept the first signed update through their old checksum-only check.
- **The person's own computer sees the project's accounts** for their own runs (T4), and a project member's code script runs there with the owner's rights (T5). Who may run the project's tests and the owner's code-script switch are the controls.
- **The static script guard is not a security boundary** (`src/engine/custom/guard.ts`).
- **Masking is by known value.** A secret shorter than 4 characters is not masked, and a secret transformed in a way the scrub does not know survives.
- **Machine binding** stops a credential copied on its own, not one copied together with the `runner.machine` file.
- **An enrollment code is a credential for 30 minutes.** Whoever has the download first can enroll it.
- **Revoking access does not stop a running test run**; it stops the next one (sessions end within one heartbeat).
- **A deploy or restart hands runner runs over instead of stopping them**: the runner keeps the run, its credential and the run's secrets, and the next platform process picks the same task up (same task id and attempt id, so fencing is unchanged). A result is attached only to exactly the work that was sent (scripts, baselines and helpers by sha256, the environment without its secret values, variants); the secret values are never part of the comparison. A test whose script changed in between is stopped and run again, never twice at once (`docs/features/runner-restarts.md`). A run sequence (runbook) is not resumed.
- **No per-organisation cap on runs.** One active job per project and `DISPATCH_CONCURRENCY` (8) per platform are the only limits; one organisation can fill every dispatch slot.
- **Schedule-started runbooks have no owner**, so a personal runner never takes their runs.
- **AI authoring is refused in `runners` mode**: exploring, a test described in words, agent runs and security assessments need a browser on the server, which this mode does not open.
- **Server helpers in `runners` mode.** The saved sign-in is not checked before a run, browser repair is not offered, mailbox steps fail on a runner, and the test-data reset is sent only to a public address.
- **Per-process limits.** The upload reservation and the session state live in the platform's memory; the agent routes are served by one process, and a restart ends recordings and phone sessions.
- **"Use my connected phone" is read again when a task is handed to the runner** (`handOut`, `agent-services.ts`): turning it off holds every run, exploration and session not yet taken. A task the runner already took keeps what it was given.
- **The list of past live sessions** still shows each session's address and counts to the project (no page text, pictures or typed values).
- **Real-machine coverage.** The real-machine workflow runs on GitHub's `windows-2022` and `windows-2025` images, which are **Windows Server**, not Windows 10 or 11 desktop: SmartScreen, consumer Defender settings and sign-in start are not the same there. GitHub's macOS images do not exercise Gatekeeper the way a browser download does, because their files carry no quarantine flag. It has not run yet.
- **The runner runs only while its owner is signed in** (a locked screen is fine). There is no Windows service or LaunchDaemon on purpose: it would run customers' code as SYSTEM or root, and Windows Session 0 has no desktop for headed runs.

## 8. Tests behind these controls

- **Ran during the audit (Linux, Node 22):** `agent-platform-unit`, `live-hardening`, `agent-safety-unit`, `runner-update-unit`, `runner-installer-kit`, `record-agent-unit`, `runner-limit-unit`.
- **This round's tests:** `tests/runner-enroll.test.ts` (enrollment with the real agent program, the Linux credential store, rotation, machine binding), `tests/runner-personal.test.ts` (eligibility, per-run choice, switches, cross-person 404), `tests/credential-store-unit.test.ts` (the DPAPI and Keychain commands), `tests/runner-protocol2.test.ts` and `runner-protocol2-unit` (fencing, scrubbed heartbeat lines, encoded secrets, upload reservation, an unchanged protocol-1 agent), `tests/runner-only-mode.test.ts` (no browser or local executor on the server), `tests/runner-address-guard.test.ts`, `tests/runner-sessions-personal.test.ts`, `runner-update-unit` (signature, manifest and sequence checks), `tests/environment-accounts-unit.test.ts`, and `tests/secret-leak.test.ts` and the access tests, which must still pass. `archive/PROGRESS.md` records which ran in the rounds that built them.
