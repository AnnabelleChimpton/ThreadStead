ALTER TABLE "Post" ADD COLUMN "publishId" TEXT;
CREATE UNIQUE INDEX "Post_authorId_publishId_key" ON "Post" ("authorId", "publishId");

-- Survives a Post deletion so a failed removal can still be retried.
CREATE TABLE "RingDelivery" (
  "postId" TEXT NOT NULL,
  "slug" TEXT NOT NULL,
  "authorId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "uri" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "revision" INTEGER NOT NULL DEFAULT 1,
  "dueAt" TIMESTAMP(3),
  "attempts" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("postId", "slug")
);
CREATE INDEX "RingDelivery_dueAt_idx" ON "RingDelivery" ("dueAt");
CREATE INDEX "RingDelivery_authorId_idx" ON "RingDelivery" ("authorId");
