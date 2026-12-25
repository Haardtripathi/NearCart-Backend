-- Shop details that keep following the Partner app after approval; a new name or a move waits for the admin.
ALTER TABLE "Shop" ADD COLUMN "fssaiNumber" TEXT;
ALTER TABLE "Shop" ADD COLUMN "gstin" TEXT;
ALTER TABLE "Shop" ADD COLUMN "listingSyncedAt" DATETIME;
ALTER TABLE "Shop" ADD COLUMN "pendingDetails" JSONB;
