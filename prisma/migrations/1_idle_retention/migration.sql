-- Idle/retention: persisted seq high-water mark (seq never resets even
-- after old balls are deleted) + retired commentary counters so AI usage
-- totals survive retention + restart.
ALTER TABLE "Match" ADD COLUMN "lastSeq" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Match" ADD COLUMN "retiredLlm" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Match" ADD COLUMN "retiredTemplate" INTEGER NOT NULL DEFAULT 0;
