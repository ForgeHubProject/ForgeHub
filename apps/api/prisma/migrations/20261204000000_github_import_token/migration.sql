-- A person's GitHub token for importing a private repository (#319), encrypted, kept only while its import runs.
-- CreateTable
CREATE TABLE "GithubImportToken" (
    "repoId" TEXT NOT NULL PRIMARY KEY,
    "token" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "GithubImportToken_repoId_fkey" FOREIGN KEY ("repoId") REFERENCES "Repo" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
