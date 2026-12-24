-- A verified email is what makes a tester active. Google sign-up, admin-created
-- accounts and role changes used to skip that step, leaving verified accounts
-- with a pending tester profile.
UPDATE "tester_profiles" AS t
SET "status" = 'ACTIVE', "verified_at" = NOW(), "updated_at" = NOW()
FROM "users" AS u
WHERE u."id" = t."user_id"
  AND t."status" = 'PENDING'
  AND u."status" = 'ACTIVE'
  AND u."email_verified_at" IS NOT NULL
  AND u."deleted_at" IS NULL;
