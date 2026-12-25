-- Lunch break, weekly day off, holidays and "no orders for 30 minutes". Additive.
ALTER TABLE "Shop" ADD COLUMN "breakStart" TEXT;
ALTER TABLE "Shop" ADD COLUMN "breakEnd" TEXT;
ALTER TABLE "Shop" ADD COLUMN "weeklyOffDays" TEXT;
ALTER TABLE "Shop" ADD COLUMN "holidays" JSONB;
ALTER TABLE "Shop" ADD COLUMN "pausedUntil" DATETIME;
