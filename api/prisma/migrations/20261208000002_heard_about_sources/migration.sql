-- CreateTable
CREATE TABLE "heard_about_sources" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "heard_about_sources_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "heard_about_sources_name_key" ON "heard_about_sources"("name");

-- CreateIndex
CREATE UNIQUE INDEX "heard_about_sources_slug_key" ON "heard_about_sources"("slug");

-- The answers the form offered before this list became editable.
INSERT INTO "heard_about_sources" ("id", "name", "slug") VALUES
    ('heard_linkedin', 'LinkedIn', 'linkedin'),
    ('heard_google_ads', 'Google Ads', 'google-ads'),
    ('heard_google_search', 'Google Search', 'google-search'),
    ('heard_instagram', 'Instagram', 'instagram'),
    ('heard_facebook', 'Facebook', 'facebook'),
    ('heard_referral', 'Referral', 'referral'),
    ('heard_other', 'Other', 'other')
ON CONFLICT DO NOTHING;
