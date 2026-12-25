-- The customer also rates the driver, and the shop can answer a review.
ALTER TABLE "OrderReview" ADD COLUMN "driverRating" INTEGER;
ALTER TABLE "OrderReview" ADD COLUMN "avoidDriver" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "OrderReview" ADD COLUMN "shopReply" TEXT;
ALTER TABLE "OrderReview" ADD COLUMN "shopRepliedAt" DATETIME;
