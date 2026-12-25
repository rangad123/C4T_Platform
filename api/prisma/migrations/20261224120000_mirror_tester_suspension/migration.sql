-- Owner decision 5 (2026-12-24): suspending or reinstating an account on the
-- Users page now moves the tester profile too. Bring existing rows in step.

-- Account suspended on Users, profile left active or pending: suspend the profile.
UPDATE "tester_profiles" AS t
SET "status" = 'SUSPENDED', "updated_at" = NOW()
FROM "users" AS u
WHERE u."id" = t."user_id"
  AND u."status" = 'SUSPENDED'
  AND t."status" IN ('ACTIVE', 'PENDING');

-- No reverse step: a profile suspended on the Testers page while the account stayed
-- active is a deliberate suspension from before the mirroring, so it is left alone.
