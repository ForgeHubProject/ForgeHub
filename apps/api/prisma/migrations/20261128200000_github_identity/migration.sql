-- CreateTable
CREATE TABLE "GithubIdentity" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "githubId" INTEGER NOT NULL,
    "login" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "GithubIdentity_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "GithubIdentity_userId_key" ON "GithubIdentity"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "GithubIdentity_githubId_key" ON "GithubIdentity"("githubId");
