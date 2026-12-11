# AI Testing Platform

Give it an application URL. It explores the app, understands it, plans tests, generates
executable Playwright / API test scripts from a framework-independent specification, and stores the
suite. The checks run straight away; the test cases it writes are **not run until you run them**, and that first run
validates and repairs them. No chat interface — the AI is a backend worker.

```
URL → discover → understand → plan → author specs → render scripts → execute → repair → validated suite
```

**Feature guides:** [identity & access control](docs/features/checks/identity.md) · [performance](docs/features/checks/performance.md) · [API contracts & diff](docs/features/checks/contracts.md) · [form input](docs/features/checks/input-checks.md) · [reports](docs/features/runs/reports.md) · [test quality](docs/features/authoring/test-quality.md) · [checks](docs/features/checks/checks.md) · [browsers](docs/features/checks/variants.md) · [schedules & alerts](docs/features/runs/schedules.md) · [CI](docs/features/integrations/ci.md) · [issues](docs/features/integrations/issues.md) · [environments & test data](docs/features/authoring/environments-and-data.md) · [site memory](docs/features/exploration/site-memory.md) · [vision judgement](docs/features/ai/vision-judgement.md) · [repair suggestions & deploy triggers](docs/features/runs/healing-and-triggers.md) · [load check](docs/features/checks/load-testing.md) · [test data cleanup](docs/features/authoring/test-data-cleanup.md) · [dashboard](docs/features/runs/dashboard.md) · [plain-English tests](docs/features/authoring/plain-english-tests.md) · [failure evidence](docs/features/runs/failure-evidence.md) · [MCP server](docs/features/integrations/mcp-server.md) · [Teams, email & Maestro](docs/features/integrations/notifications-and-import.md) · [runbooks](docs/features/runs/runbooks.md) · [manual cases & sign-off](docs/features/authoring/manual-cases-and-signoff.md) · [Notion & Sentry](docs/features/integrations/notion-and-sentry.md) · [storage & backup](docs/features/administration/storage-and-backup.md) · [AI usage budgets](docs/features/ai/ai-usage-budgets.md) · [quarantine](docs/features/runs/quarantine.md) · [framework adapters](docs/features/integrations/framework-adapters.md) · [runner agent](docs/features/runners/runner-agent.md) · [agent setup](docs/features/runners/runner-agent-setup.md) · [Windows desktop tests](docs/features/authoring/windows-desktop-tests.md) · [object repository](docs/features/authoring/object-repository.md) · [framework settings](docs/features/authoring/framework-settings.md) · [live updates](docs/features/runs/live-stream.md) · [recorder](docs/features/authoring/recorder.md) · [hand-written tests](docs/features/authoring/custom-scripts.md) · [Git import](docs/features/integrations/git-import.md) · [visual builder](docs/features/authoring/visual-builder.md) · [iOS tests](docs/features/phone/ios-tests.md) · [live session](docs/features/integrations/live-session.md) · [doctor](docs/features/administration/doctor.md) · [reusable steps](docs/features/authoring/step-blocks.md) · [text tests](docs/features/authoring/text-tests.md) · [run control](docs/features/runs/ux-run-control.md) · [explain in place](docs/features/ux/ux-explain.md) · [navigation](docs/features/ux/ux-navigation.md) · [test workbench](docs/features/authoring/ux-workbench.md) · [first run](docs/features/ux/ux-first-run.md) · [in-app guide](docs/features/ux/ux-guide.md) · [adapter plug-ins](docs/features/integrations/adapter-plugins.md) · [frames, uploads and pop-ups](docs/features/authoring/frames-uploads-popups.md) · [hard sign-ins](docs/features/authoring/hard-sign-ins.md) · [phone quality checks](docs/features/phone/phone-quality-checks.md) · [phone reliability](docs/features/phone/phone-reliability.md) · [device farms](docs/features/phone/device-farms.md) · [people and access](docs/features/administration/people-and-access.md) · [AI model reliability](docs/features/ai/ai-model-reliability.md) · [measuring the AI tester](docs/features/ai/evaluation.md) · [test suite](docs/features/administration/test-suite.md) · [production hosting](docs/features/administration/production-hosting.md) · [complete runner download](docs/features/runners/runner-complete-kit.md) · [runner browsers](docs/features/runners/runner-browsers.md) · [company networks](docs/features/runners/company-networks.md) · [runner updates](docs/features/runners/runner-updates.md) · [check this computer](docs/features/runners/runner-check.md) · [simple phone setup](docs/features/phone/phone-setup-simple.md) · [portable code tests](docs/features/authoring/portable-code-tests.md) · [real-machine checks](docs/features/runners/real-machine-checks.md) · [security assessment](docs/features/security/security-assessment.md) · [external scanners](docs/features/security/security-scanners.md)

**How to use it:** [docs/USER_GUIDE.md](docs/USER_GUIDE.md) (plain language, for testers) · **Install and run it:** [docs/ADMIN_GUIDE.md](docs/ADMIN_GUIDE.md) · **For programs:** [docs/API_REFERENCE.md](docs/API_REFERENCE.md) · **How it works:** [docs/AI_TESTING_ARCHITECTURE.md](docs/AI_TESTING_ARCHITECTURE.md)

Quick start:

```bash
npm install && npx playwright install chromium
cp .env.example .env     # add ANTHROPIC_API_KEY (or another provider)
npm run build:web && npm start        # http://127.0.0.1:4000
npm run test:fast                     # ~20 s: the tests that need no browser
npm test                              # the full suite (no LLM needed; ~30 min; `npm test -- --shard=1/4` runs a quarter)
npm run test:ui:browsers              # UI tests on Chromium, Firefox and WebKit
npm run ai-test -- run --specs specs.json --url <app> --fail-on high   # gate a CI pipeline (no AI needed)
npx @taqwright/taqwright install --with-avd      # optional: Android emulator for mobile tests
MOBILE_E2E=1 npm run test:mobile:device   # mobile tests on a real emulator
npm run demo:e2e                      # real LLM run against the bundled sample app
docker compose up --build             # or run it in Docker (set API_KEY in .env)
```

- Web tests need an LLM key. OpenAPI-driven API tests do not.
- Licensing of the reused open-source code: [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).
- `references/` holds the cloned upstream repos for study; it is git-ignored.
