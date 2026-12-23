CREATE TABLE "OrderHelpDraft" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "orderId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "activeKind" TEXT,
    "treeVersion" INTEGER NOT NULL DEFAULT 1,
    "revision" INTEGER NOT NULL DEFAULT 0,
    "orderStatus" TEXT NOT NULL,
    "promptId" TEXT NOT NULL,
    "answers" JSONB NOT NULL,
    "submissionStartedAt" DATETIME,
    "submittedCaseId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
CREATE UNIQUE INDEX "OrderHelpDraft_orderId_userId_activeKind_key" ON "OrderHelpDraft"("orderId", "userId", "activeKind");
