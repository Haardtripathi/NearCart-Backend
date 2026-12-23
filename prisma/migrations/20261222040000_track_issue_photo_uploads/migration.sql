CREATE TABLE "IssuePhotoUpload" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "orderId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "storageKey" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "claimedRequestId" TEXT,
    "linkedAt" DATETIME,
    "cleanupStartedAt" DATETIME,
    "deletedAt" DATETIME
);
CREATE UNIQUE INDEX "IssuePhotoUpload_url_key" ON "IssuePhotoUpload"("url");
CREATE INDEX "IssuePhotoUpload_claimedRequestId_deletedAt_createdAt_idx" ON "IssuePhotoUpload"("claimedRequestId", "deletedAt", "createdAt");
