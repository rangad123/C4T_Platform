-- AlterEnum
ALTER TYPE "NotificationType" ADD VALUE 'TRIAGE';

-- AlterEnum
ALTER TYPE "TriageDecisionAction" ADD VALUE 'EXTERNAL_ISSUE';

-- AlterTable
ALTER TABLE "bug_external_issues" ADD COLUMN     "check_error" TEXT,
ADD COLUMN     "checked_at" TIMESTAMP(3),
ADD COLUMN     "remote_category" TEXT,
ADD COLUMN     "remote_resolved_at" TIMESTAMP(3),
ADD COLUMN     "remote_status" TEXT;

-- CreateIndex
CREATE INDEX "bug_external_issues_key_idx" ON "bug_external_issues"("key");

-- CreateIndex
CREATE INDEX "triage_report_profiles_error_signature_idx" ON "triage_report_profiles"("error_signature");

