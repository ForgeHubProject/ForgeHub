/*
  Warnings:

  - You are about to drop the `GithubIdentity` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `GithubImportToken` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the column `importedAuthorId` on the `Issue` table. All the data in the column will be lost.
  - You are about to drop the column `importedAuthorId` on the `IssueComment` table. All the data in the column will be lost.
  - You are about to drop the column `importedAuthorId` on the `PullRequest` table. All the data in the column will be lost.
  - You are about to drop the column `importedAuthorId` on the `PullRequestComment` table. All the data in the column will be lost.
  - You are about to drop the column `importedAuthorId` on the `Release` table. All the data in the column will be lost.

*/
-- DropIndex
DROP INDEX "GithubIdentity_githubId_key";

-- DropIndex
DROP INDEX "GithubIdentity_userId_key";

-- DropTable
PRAGMA foreign_keys=off;
DROP TABLE "GithubIdentity";
PRAGMA foreign_keys=on;

-- DropTable
PRAGMA foreign_keys=off;
DROP TABLE "GithubImportToken";
PRAGMA foreign_keys=on;

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_Issue" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "repoId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT,
    "state" TEXT NOT NULL DEFAULT 'OPEN',
    "authorId" TEXT NOT NULL,
    "assigneeId" TEXT,
    "closedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "estimateMinutes" INTEGER NOT NULL DEFAULT 0,
    "spentMinutes" INTEGER NOT NULL DEFAULT 0,
    "pinnedAt" DATETIME,
    "locked" BOOLEAN NOT NULL DEFAULT false,
    "lockedAt" DATETIME,
    "lockedById" TEXT,
    "lockReason" TEXT,
    "milestoneId" TEXT,
    "importedAuthor" TEXT,
    CONSTRAINT "Issue_repoId_fkey" FOREIGN KEY ("repoId") REFERENCES "Repo" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "Issue_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "Issue_assigneeId_fkey" FOREIGN KEY ("assigneeId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Issue_milestoneId_fkey" FOREIGN KEY ("milestoneId") REFERENCES "Milestone" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_Issue" ("assigneeId", "authorId", "body", "closedAt", "createdAt", "estimateMinutes", "id", "importedAuthor", "lockReason", "locked", "lockedAt", "lockedById", "milestoneId", "number", "pinnedAt", "repoId", "spentMinutes", "state", "title", "updatedAt") SELECT "assigneeId", "authorId", "body", "closedAt", "createdAt", "estimateMinutes", "id", "importedAuthor", "lockReason", "locked", "lockedAt", "lockedById", "milestoneId", "number", "pinnedAt", "repoId", "spentMinutes", "state", "title", "updatedAt" FROM "Issue";
DROP TABLE "Issue";
ALTER TABLE "new_Issue" RENAME TO "Issue";
CREATE UNIQUE INDEX "Issue_repoId_number_key" ON "Issue"("repoId", "number");
CREATE TABLE "new_IssueComment" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "issueId" TEXT NOT NULL,
    "authorId" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "importedAuthor" TEXT,
    CONSTRAINT "IssueComment_issueId_fkey" FOREIGN KEY ("issueId") REFERENCES "Issue" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "IssueComment_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
INSERT INTO "new_IssueComment" ("authorId", "body", "createdAt", "id", "importedAuthor", "issueId", "updatedAt") SELECT "authorId", "body", "createdAt", "id", "importedAuthor", "issueId", "updatedAt" FROM "IssueComment";
DROP TABLE "IssueComment";
ALTER TABLE "new_IssueComment" RENAME TO "IssueComment";
CREATE TABLE "new_PullRequest" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "repoId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "fromBranch" TEXT NOT NULL,
    "toBranch" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'OPEN',
    "isDraft" BOOLEAN NOT NULL DEFAULT false,
    "mergedAt" DATETIME,
    "mergeMethod" TEXT,
    "mergeCommitSha" TEXT,
    "baseSha" TEXT,
    "headSha" TEXT,
    "autoMergeMethod" TEXT,
    "autoMergeById" TEXT,
    "authorId" TEXT NOT NULL,
    "milestoneId" TEXT,
    "assigneeId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "importedAuthor" TEXT,
    CONSTRAINT "PullRequest_repoId_fkey" FOREIGN KEY ("repoId") REFERENCES "Repo" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "PullRequest_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "PullRequest_assigneeId_fkey" FOREIGN KEY ("assigneeId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "PullRequest_milestoneId_fkey" FOREIGN KEY ("milestoneId") REFERENCES "Milestone" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_PullRequest" ("assigneeId", "authorId", "autoMergeById", "autoMergeMethod", "baseSha", "createdAt", "description", "fromBranch", "headSha", "id", "importedAuthor", "isDraft", "mergeCommitSha", "mergeMethod", "mergedAt", "milestoneId", "number", "repoId", "state", "title", "toBranch", "updatedAt") SELECT "assigneeId", "authorId", "autoMergeById", "autoMergeMethod", "baseSha", "createdAt", "description", "fromBranch", "headSha", "id", "importedAuthor", "isDraft", "mergeCommitSha", "mergeMethod", "mergedAt", "milestoneId", "number", "repoId", "state", "title", "toBranch", "updatedAt" FROM "PullRequest";
DROP TABLE "PullRequest";
ALTER TABLE "new_PullRequest" RENAME TO "PullRequest";
CREATE UNIQUE INDEX "PullRequest_repoId_number_key" ON "PullRequest"("repoId", "number");
CREATE TABLE "new_PullRequestComment" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "pullRequestId" TEXT NOT NULL,
    "authorId" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "importedAuthor" TEXT,
    CONSTRAINT "PullRequestComment_pullRequestId_fkey" FOREIGN KEY ("pullRequestId") REFERENCES "PullRequest" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "PullRequestComment_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
INSERT INTO "new_PullRequestComment" ("authorId", "body", "createdAt", "id", "importedAuthor", "pullRequestId", "updatedAt") SELECT "authorId", "body", "createdAt", "id", "importedAuthor", "pullRequestId", "updatedAt" FROM "PullRequestComment";
DROP TABLE "PullRequestComment";
ALTER TABLE "new_PullRequestComment" RENAME TO "PullRequestComment";
CREATE TABLE "new_Release" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "repoId" TEXT NOT NULL,
    "tagName" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "body" TEXT,
    "isDraft" BOOLEAN NOT NULL DEFAULT false,
    "isPrerelease" BOOLEAN NOT NULL DEFAULT false,
    "authorId" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "importedAuthor" TEXT,
    CONSTRAINT "Release_repoId_fkey" FOREIGN KEY ("repoId") REFERENCES "Repo" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "Release_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
INSERT INTO "new_Release" ("authorId", "body", "createdAt", "id", "importedAuthor", "isDraft", "isPrerelease", "name", "repoId", "tagName", "updatedAt") SELECT "authorId", "body", "createdAt", "id", "importedAuthor", "isDraft", "isPrerelease", "name", "repoId", "tagName", "updatedAt" FROM "Release";
DROP TABLE "Release";
ALTER TABLE "new_Release" RENAME TO "Release";
CREATE UNIQUE INDEX "Release_repoId_tagName_key" ON "Release"("repoId", "tagName");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
