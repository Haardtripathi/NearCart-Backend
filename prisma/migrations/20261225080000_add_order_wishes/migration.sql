-- What the customer asked for at checkout: "send the rest" when something is missing, and which
-- notes they pay with (so the driver brings change).
ALTER TABLE "Order" ADD COLUMN "ifMissing" TEXT;
ALTER TABLE "Order" ADD COLUMN "paysWith" INTEGER;
