-- Git LFS (#305): when an object was found unlinked, for the cleanup sweep, and
-- which links a fork inherited rather than had uploaded, for storage caps.
ALTER TABLE "LfsObject" ADD COLUMN "orphanedAt" DATETIME;
ALTER TABLE "RepoLfsObject" ADD COLUMN "inherited" BOOLEAN NOT NULL DEFAULT false;
