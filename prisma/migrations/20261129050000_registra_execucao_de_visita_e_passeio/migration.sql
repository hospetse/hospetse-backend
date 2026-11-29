BEGIN;

ALTER TABLE "service_requests"
  ADD COLUMN "platform_fee_amount" DECIMAL(10,2),
  ADD CONSTRAINT "service_requests_platform_fee_amount_check"
    CHECK ("platform_fee_amount" BETWEEN 0 AND "total_value");

ALTER TABLE "pet_activity_logs"
  ALTER COLUMN "reservation_id" DROP NOT NULL,
  ADD COLUMN "service_request_id" UUID REFERENCES "service_requests"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD COLUMN "latitude" DOUBLE PRECISION,
  ADD COLUMN "longitude" DOUBLE PRECISION,
  ADD CONSTRAINT "pet_activity_logs_subject_check" CHECK (num_nonnulls("reservation_id", "service_request_id") = 1),
  ADD CONSTRAINT "pet_activity_logs_execution_check" CHECK (
    "service_request_id" IS NULL OR (
      "activity_type" IN ('start', 'end') AND "author_id" IS NOT NULL AND "photo_url" IS NOT NULL
      AND "latitude" IS NOT NULL AND "longitude" IS NOT NULL
      AND "latitude" BETWEEN -90 AND 90 AND "longitude" BETWEEN -180 AND 180
    )
  );

CREATE INDEX "pet_activity_logs_service_request_id_registered_at_idx"
  ON "pet_activity_logs"("service_request_id", "registered_at");
CREATE UNIQUE INDEX "pet_activity_logs_service_execution_once_idx"
  ON "pet_activity_logs"("service_request_id", "activity_type")
  WHERE "service_request_id" IS NOT NULL AND "activity_type" IN ('start', 'end');

ALTER TABLE "payment_transactions"
  ADD COLUMN "service_request_id" UUID REFERENCES "service_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  DROP CONSTRAINT "payment_transactions_subject_check",
  ADD CONSTRAINT "payment_transactions_subject_check" CHECK (
    ("type" IN ('payment', 'refund') AND num_nonnulls("reservation_id", "service_request_id") = 1)
    OR ("type" = 'payout' AND "provider_id" IS NOT NULL AND "service_request_id" IS NULL)
  );

CREATE UNIQUE INDEX "payment_transactions_service_request_id_idempotency_key_key"
  ON "payment_transactions"("service_request_id", "idempotency_key");
CREATE UNIQUE INDEX "payment_transactions_active_service_payment_idx"
  ON "payment_transactions"("service_request_id")
  WHERE "service_request_id" IS NOT NULL AND "type" = 'payment' AND "status" IN ('pending', 'approved');

ALTER TABLE "financial_entries"
  ADD COLUMN "service_request_id" UUID REFERENCES "service_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ALTER COLUMN "reservation_id" DROP NOT NULL,
  ADD CONSTRAINT "financial_entries_subject_check" CHECK (num_nonnulls("reservation_id", "service_request_id") = 1);

CREATE INDEX "financial_entries_service_request_id_idx" ON "financial_entries"("service_request_id");
CREATE UNIQUE INDEX "financial_entries_service_net_once_idx" ON "financial_entries"("service_request_id")
  WHERE "service_request_id" IS NOT NULL AND "type" = 'host_net';

COMMIT;
