-- CreateEnum
CREATE TYPE "TriageIssueStatus" AS ENUM ('NEW', 'NEEDS_INFO', 'CONFIRMED', 'IN_PROGRESS', 'FIXED', 'RETESTING', 'VERIFIED', 'REOPENED', 'NOT_A_BUG', 'MERGED');

-- CreateEnum
CREATE TYPE "TriagePriority" AS ENUM ('P0', 'P1', 'P2', 'P3');

-- CreateEnum
CREATE TYPE "TriageSource" AS ENUM ('SYSTEM', 'AI', 'HUMAN');

-- CreateEnum
CREATE TYPE "TriageMatchKind" AS ENUM ('EXACT_DUPLICATE', 'LIKELY_DUPLICATE', 'RELATED', 'INDEPENDENT');

-- CreateEnum
CREATE TYPE "TriageReviewState" AS ENUM ('PROPOSED', 'ACCEPTED', 'REJECTED', 'SUPERSEDED');

-- CreateEnum
CREATE TYPE "TriageRecommendationKind" AS ENUM ('SUMMARY', 'CLASSIFICATION', 'ROOT_CAUSE', 'IMPACT', 'SEVERITY', 'PRIORITY', 'MISSING_INFO', 'INVESTIGATION');

-- CreateEnum
CREATE TYPE "TriageRunKind" AS ENUM ('INGEST', 'ANALYSE');

-- CreateEnum
CREATE TYPE "TriageRunStatus" AS ENUM ('QUEUED', 'RUNNING', 'DONE', 'FAILED', 'BLOCKED');

-- CreateEnum
CREATE TYPE "TriageDecisionAction" AS ENUM ('CREATE_ISSUE', 'LINK_REPORT', 'SEPARATE_REPORT', 'MERGE_ISSUE', 'EDIT', 'SET_SEVERITY', 'SET_PRIORITY', 'ACCEPT_RECOMMENDATION', 'REJECT_RECOMMENDATION', 'ACCEPT_MATCH', 'REJECT_MATCH', 'CONFIRM', 'REQUEST_INFO', 'ASSIGN', 'NOT_A_BUG', 'MARK_FIXED', 'SEND_RETEST', 'VERIFY', 'REOPEN');

-- CreateEnum
CREATE TYPE "TriageRecurrenceKind" AS ENUM ('REOPENED', 'RECURRED_AFTER_FIX');

-- CreateTable
CREATE TABLE "triage_issues" (
    "id" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "summary" TEXT,
    "status" "TriageIssueStatus" NOT NULL DEFAULT 'NEW',
    "severity" "BugSeverity",
    "priority" "TriagePriority",
    "root_cause" TEXT,
    "assignee_id" TEXT,
    "merged_into_id" TEXT,
    "created_by_id" TEXT,
    "first_reported_at" TIMESTAMP(3) NOT NULL,
    "last_reported_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "triage_issues_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "triage_issue_reports" (
    "id" TEXT NOT NULL,
    "issue_id" TEXT NOT NULL,
    "bug_id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "source" "TriageSource" NOT NULL,
    "match_id" TEXT,
    "added_by_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "triage_issue_reports_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "triage_report_profiles" (
    "bug_id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "content_hash" TEXT NOT NULL,
    "error_signature" TEXT,
    "urls" TEXT[],
    "endpoints" TEXT[],
    "stack_frames" TEXT[],
    "components" TEXT[],
    "environment" JSONB NOT NULL,
    "evidence" JSONB NOT NULL,
    "missing_info" TEXT[],
    "test_case_id" TEXT,
    "test_report_id" TEXT,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "triage_report_profiles_pkey" PRIMARY KEY ("bug_id")
);

-- CreateTable
CREATE TABLE "triage_matches" (
    "id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "bug_id" TEXT NOT NULL,
    "candidate_bug_id" TEXT NOT NULL,
    "kind" "TriageMatchKind" NOT NULL,
    "method" "TriageSource" NOT NULL,
    "confidence" INTEGER NOT NULL,
    "signals" JSONB NOT NULL,
    "explanation" TEXT NOT NULL,
    "recommendation_run_id" TEXT,
    "state" "TriageReviewState" NOT NULL DEFAULT 'PROPOSED',
    "decided_by_id" TEXT,
    "decided_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "triage_matches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "triage_recommendations" (
    "id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "issue_id" TEXT,
    "bug_id" TEXT,
    "run_id" TEXT NOT NULL,
    "kind" "TriageRecommendationKind" NOT NULL,
    "value" JSONB NOT NULL,
    "rationale" TEXT NOT NULL,
    "evidence" JSONB NOT NULL,
    "confidence" INTEGER NOT NULL,
    "source" "TriageSource" NOT NULL,
    "model" TEXT,
    "prompt_version" TEXT,
    "state" "TriageReviewState" NOT NULL DEFAULT 'PROPOSED',
    "decided_by_id" TEXT,
    "decided_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "triage_recommendations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "triage_runs" (
    "id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "kind" "TriageRunKind" NOT NULL,
    "bug_id" TEXT,
    "issue_id" TEXT,
    "requested_by_id" TEXT,
    "payer_id" TEXT,
    "status" "TriageRunStatus" NOT NULL DEFAULT 'QUEUED',
    "message" TEXT,
    "model" TEXT,
    "prompt_version" TEXT,
    "input_hash" TEXT,
    "started_at" TIMESTAMP(3),
    "finished_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "triage_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "triage_decisions" (
    "id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "issue_id" TEXT NOT NULL,
    "action" "TriageDecisionAction" NOT NULL,
    "source" "TriageSource" NOT NULL,
    "actor_id" TEXT,
    "bug_id" TEXT,
    "recommendation_id" TEXT,
    "match_id" TEXT,
    "from_value" JSONB,
    "to_value" JSONB,
    "note" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "triage_decisions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "triage_recurrences" (
    "id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "issue_id" TEXT NOT NULL,
    "bug_id" TEXT NOT NULL,
    "kind" "TriageRecurrenceKind" NOT NULL,
    "previous_status" "TriageIssueStatus" NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "triage_recurrences_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "triage_issues_reference_key" ON "triage_issues"("reference");

-- CreateIndex
CREATE INDEX "triage_issues_project_id_status_idx" ON "triage_issues"("project_id", "status");

-- CreateIndex
CREATE INDEX "triage_issues_project_id_priority_idx" ON "triage_issues"("project_id", "priority");

-- CreateIndex
CREATE INDEX "triage_issues_project_id_last_reported_at_idx" ON "triage_issues"("project_id", "last_reported_at");

-- CreateIndex
CREATE INDEX "triage_issues_assignee_id_idx" ON "triage_issues"("assignee_id");

-- CreateIndex
CREATE INDEX "triage_issues_merged_into_id_idx" ON "triage_issues"("merged_into_id");

-- CreateIndex
CREATE UNIQUE INDEX "triage_issue_reports_bug_id_key" ON "triage_issue_reports"("bug_id");

-- CreateIndex
CREATE INDEX "triage_issue_reports_issue_id_idx" ON "triage_issue_reports"("issue_id");

-- CreateIndex
CREATE INDEX "triage_issue_reports_project_id_idx" ON "triage_issue_reports"("project_id");

-- CreateIndex
CREATE INDEX "triage_report_profiles_project_id_error_signature_idx" ON "triage_report_profiles"("project_id", "error_signature");

-- CreateIndex
CREATE INDEX "triage_matches_project_id_state_idx" ON "triage_matches"("project_id", "state");

-- CreateIndex
CREATE INDEX "triage_matches_candidate_bug_id_idx" ON "triage_matches"("candidate_bug_id");

-- CreateIndex
CREATE UNIQUE INDEX "triage_matches_bug_id_candidate_bug_id_key" ON "triage_matches"("bug_id", "candidate_bug_id");

-- CreateIndex
CREATE INDEX "triage_recommendations_issue_id_kind_state_idx" ON "triage_recommendations"("issue_id", "kind", "state");

-- CreateIndex
CREATE INDEX "triage_recommendations_bug_id_idx" ON "triage_recommendations"("bug_id");

-- CreateIndex
CREATE INDEX "triage_recommendations_run_id_idx" ON "triage_recommendations"("run_id");

-- CreateIndex
CREATE INDEX "triage_runs_status_created_at_idx" ON "triage_runs"("status", "created_at");

-- CreateIndex
CREATE INDEX "triage_runs_issue_id_idx" ON "triage_runs"("issue_id");

-- CreateIndex
CREATE INDEX "triage_runs_bug_id_idx" ON "triage_runs"("bug_id");

-- CreateIndex
CREATE INDEX "triage_decisions_issue_id_created_at_idx" ON "triage_decisions"("issue_id", "created_at");

-- CreateIndex
CREATE INDEX "triage_decisions_project_id_created_at_idx" ON "triage_decisions"("project_id", "created_at");

-- CreateIndex
CREATE INDEX "triage_recurrences_project_id_created_at_idx" ON "triage_recurrences"("project_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "triage_recurrences_issue_id_bug_id_kind_key" ON "triage_recurrences"("issue_id", "bug_id", "kind");

-- AddForeignKey
ALTER TABLE "triage_issues" ADD CONSTRAINT "triage_issues_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "triage_issues" ADD CONSTRAINT "triage_issues_assignee_id_fkey" FOREIGN KEY ("assignee_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "triage_issues" ADD CONSTRAINT "triage_issues_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "triage_issues" ADD CONSTRAINT "triage_issues_merged_into_id_fkey" FOREIGN KEY ("merged_into_id") REFERENCES "triage_issues"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "triage_issue_reports" ADD CONSTRAINT "triage_issue_reports_issue_id_fkey" FOREIGN KEY ("issue_id") REFERENCES "triage_issues"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "triage_issue_reports" ADD CONSTRAINT "triage_issue_reports_bug_id_fkey" FOREIGN KEY ("bug_id") REFERENCES "bugs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "triage_issue_reports" ADD CONSTRAINT "triage_issue_reports_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "triage_issue_reports" ADD CONSTRAINT "triage_issue_reports_match_id_fkey" FOREIGN KEY ("match_id") REFERENCES "triage_matches"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "triage_report_profiles" ADD CONSTRAINT "triage_report_profiles_bug_id_fkey" FOREIGN KEY ("bug_id") REFERENCES "bugs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "triage_report_profiles" ADD CONSTRAINT "triage_report_profiles_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "triage_matches" ADD CONSTRAINT "triage_matches_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "triage_matches" ADD CONSTRAINT "triage_matches_bug_id_fkey" FOREIGN KEY ("bug_id") REFERENCES "bugs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "triage_matches" ADD CONSTRAINT "triage_matches_candidate_bug_id_fkey" FOREIGN KEY ("candidate_bug_id") REFERENCES "bugs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "triage_matches" ADD CONSTRAINT "triage_matches_recommendation_run_id_fkey" FOREIGN KEY ("recommendation_run_id") REFERENCES "triage_runs"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "triage_recommendations" ADD CONSTRAINT "triage_recommendations_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "triage_recommendations" ADD CONSTRAINT "triage_recommendations_issue_id_fkey" FOREIGN KEY ("issue_id") REFERENCES "triage_issues"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "triage_recommendations" ADD CONSTRAINT "triage_recommendations_bug_id_fkey" FOREIGN KEY ("bug_id") REFERENCES "bugs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "triage_recommendations" ADD CONSTRAINT "triage_recommendations_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "triage_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "triage_runs" ADD CONSTRAINT "triage_runs_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "triage_runs" ADD CONSTRAINT "triage_runs_bug_id_fkey" FOREIGN KEY ("bug_id") REFERENCES "bugs"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "triage_runs" ADD CONSTRAINT "triage_runs_issue_id_fkey" FOREIGN KEY ("issue_id") REFERENCES "triage_issues"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "triage_runs" ADD CONSTRAINT "triage_runs_requested_by_id_fkey" FOREIGN KEY ("requested_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "triage_runs" ADD CONSTRAINT "triage_runs_payer_id_fkey" FOREIGN KEY ("payer_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "triage_decisions" ADD CONSTRAINT "triage_decisions_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "triage_decisions" ADD CONSTRAINT "triage_decisions_issue_id_fkey" FOREIGN KEY ("issue_id") REFERENCES "triage_issues"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "triage_decisions" ADD CONSTRAINT "triage_decisions_actor_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "triage_decisions" ADD CONSTRAINT "triage_decisions_bug_id_fkey" FOREIGN KEY ("bug_id") REFERENCES "bugs"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "triage_recurrences" ADD CONSTRAINT "triage_recurrences_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "triage_recurrences" ADD CONSTRAINT "triage_recurrences_issue_id_fkey" FOREIGN KEY ("issue_id") REFERENCES "triage_issues"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "triage_recurrences" ADD CONSTRAINT "triage_recurrences_bug_id_fkey" FOREIGN KEY ("bug_id") REFERENCES "bugs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

