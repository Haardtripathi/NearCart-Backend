-- Delivery batching + Saver delivery — 2026-09-26
--
-- HAND-APPLY BEFORE DEPLOYING the backend that reads these columns (`prisma migrate` / `db push`
-- do not work against this project's libsql:// DATABASE_URL):
--
--     turso db shell <database-name> < prisma/manual-ddl/2026-09-26-delivery-batching.sql
--
-- Purely additive: four new columns with defaults and one index. ALTER TABLE ADD COLUMN is not
-- idempotent in SQLite — a second run fails on the first ALTER and changes nothing.

ALTER TABLE "Order" ADD COLUMN "checkoutGroupId" TEXT;
ALTER TABLE "Order" ADD COLUMN "combinedDelivery" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Order" ADD COLUMN "deliverySpeed" TEXT NOT NULL DEFAULT 'STANDARD';
ALTER TABLE "Order" ADD COLUMN "saverDiscount" INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS "Order_checkoutGroupId_idx" ON "Order"("checkoutGroupId");
