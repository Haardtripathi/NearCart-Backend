-- "Order for later": the hour the customer chose. Null = as soon as possible.
ALTER TABLE "Order" ADD COLUMN "deliverFrom" DATETIME;
ALTER TABLE "Order" ADD COLUMN "deliverUntil" DATETIME;
