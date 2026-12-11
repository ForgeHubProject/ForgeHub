-- Git LFS locks (#305): a path one person holds in a repository.
-- CreateTable
CREATE TABLE "LfsLock" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "repoId" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "lockedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "LfsLock_repoId_fkey" FOREIGN KEY ("repoId") REFERENCES "Repo" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "LfsLock_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "LfsLock_ownerId_idx" ON "LfsLock"("ownerId");

-- CreateIndex
CREATE UNIQUE INDEX "LfsLock_repoId_path_key" ON "LfsLock"("repoId", "path");
