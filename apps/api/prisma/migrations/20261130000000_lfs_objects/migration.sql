-- Git LFS (#305): objects stored once per server by content, and the repositories that link each one.
-- CreateTable
CREATE TABLE "LfsObject" (
    "oid" TEXT NOT NULL PRIMARY KEY,
    "size" BIGINT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "RepoLfsObject" (
    "repoId" TEXT NOT NULL,
    "oid" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,

    PRIMARY KEY ("repoId", "oid"),
    CONSTRAINT "RepoLfsObject_repoId_fkey" FOREIGN KEY ("repoId") REFERENCES "Repo" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "RepoLfsObject_oid_fkey" FOREIGN KEY ("oid") REFERENCES "LfsObject" ("oid") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "RepoLfsObject_oid_idx" ON "RepoLfsObject"("oid");

