-- AlterTable
ALTER TABLE "tester_profiles" ADD COLUMN     "resume_file_id" TEXT;

-- AddForeignKey
ALTER TABLE "tester_profiles" ADD CONSTRAINT "tester_profiles_resume_file_id_fkey" FOREIGN KEY ("resume_file_id") REFERENCES "file_objects"("id") ON DELETE SET NULL ON UPDATE CASCADE;
