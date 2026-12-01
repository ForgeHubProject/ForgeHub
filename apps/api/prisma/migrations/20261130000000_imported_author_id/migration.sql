-- AlterTable
ALTER TABLE "Issue" ADD COLUMN "importedAuthorId" INTEGER;

-- AlterTable
ALTER TABLE "IssueComment" ADD COLUMN "importedAuthorId" INTEGER;

-- AlterTable
ALTER TABLE "PullRequest" ADD COLUMN "importedAuthorId" INTEGER;

-- AlterTable
ALTER TABLE "PullRequestComment" ADD COLUMN "importedAuthorId" INTEGER;

-- AlterTable
ALTER TABLE "Release" ADD COLUMN "importedAuthorId" INTEGER;
