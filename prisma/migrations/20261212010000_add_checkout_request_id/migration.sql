ALTER TABLE "Order" ADD COLUMN "checkoutRequestId" TEXT;
CREATE UNIQUE INDEX "Order_customerUserId_shopRecordId_checkoutRequestId_key" ON "Order"("customerUserId", "shopRecordId", "checkoutRequestId");
ALTER TABLE "Order" ADD COLUMN "inventoryTargetOrganizationId" TEXT;
ALTER TABLE "Order" ADD COLUMN "inventoryTargetBranchId" TEXT;
