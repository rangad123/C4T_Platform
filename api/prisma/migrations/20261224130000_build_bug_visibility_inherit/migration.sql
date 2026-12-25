-- The per-build "testers can see others' bugs" setting was saved but never read, and the build form
-- saved an unticked box as false. Access now honours build ?? project, so every saved build value
-- goes back to "inherit" (NULL) rather than quietly turning sharing off on those builds.
UPDATE "builds" SET "testers_can_see_other_bugs" = NULL WHERE "testers_can_see_other_bugs" IS NOT NULL;
