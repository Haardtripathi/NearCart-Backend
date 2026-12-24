-- What a customer looked for and no shop nearby had.
CREATE TABLE "SearchMiss" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "term" TEXT NOT NULL,
    "latitude" REAL NOT NULL,
    "longitude" REAL NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SearchMiss_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "SearchMiss_userId_term_key" ON "SearchMiss"("userId", "term");
CREATE INDEX "SearchMiss_createdAt_idx" ON "SearchMiss"("createdAt");
