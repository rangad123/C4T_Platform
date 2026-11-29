# Prompt log

One entry per phase of a programme the owner briefs: date, title, where the full brief is kept, and the outcome. Newest last.

## 2026-11-28: Shared Knowledge & Caching programme, Phase 1

- **Brief:** the owner's programme prompt, kept word for word in the programme folder of the team's private planning notes (not in this repository).
- **Scope:** a shared, project-level page knowledge that every agent run and every authorised member of a project reuses; identity, freshness and targeted invalidation per page; a claim so that two runs do not explore the same site at once.
- **Outcome:** implemented and verified locally (migration 77: `page_knowledge` and `knowledge_claims`, additive, no backfill); waiting for the owner's review before Phase 2. Not committed or deployed.

## 2026-11-28: Shared Knowledge & Caching programme, Phase 2

- **Brief:** the same programme prompt, Phase 2 section (AI, computation and artifact caching), with the owner's answers of 2026-11-28 (exact answers shared across keys in a project when provider, model and endpoint match, and only on a provider's own endpoint, never through a custom base URL or gateway; paid measurement capped at $30, Haiku only; provider cache retention unchanged).
- **Scope:** exact AI answer cache fixes (planning model and fallbacks in the identity, partial or fallback answers not kept, split analysis and requirement import cached, single-flight, a per-job summary); provider prompt caching (OpenAI cache key, stable prefixes first, usage filed under the answering model); Test Case Generation reuses the cases of unchanged requirements; conditional GET for the OpenAPI download and a spec location hint (migration 78: `app_sources` etag and last_modified, additive); a processor version and an accessibility ruleset stamp; analysis refused while an exploration that analyses is running.
- **Outcome:** implemented and verified locally with scripted models; see the phase report in the team's planning notes. Waiting for the owner's review before Phase 3. Not committed or deployed.
