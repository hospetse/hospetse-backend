ALTER TABLE "service_requests"
    ADD COLUMN "decided_at" TIMESTAMPTZ(3),
    ADD COLUMN "rejection_reason" VARCHAR(500);
