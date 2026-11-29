BEGIN;

ALTER TABLE "service_requests"
  ADD COLUMN "platform_fee_amount" DECIMAL(10,2),
  ADD CONSTRAINT "service_requests_platform_fee_amount_check"
    CHECK ("platform_fee_amount" BETWEEN 0 AND "total_value");

CREATE TABLE "service_execution_events" (
    "service_request_id" UUID NOT NULL REFERENCES "service_requests"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "kind" VARCHAR(5) NOT NULL,
    "recorded_at" TIMESTAMPTZ(3) NOT NULL,
    "latitude" DOUBLE PRECISION NOT NULL,
    "longitude" DOUBLE PRECISION NOT NULL,
    "photo_key" VARCHAR(2048) NOT NULL,
    "observations" VARCHAR(1000),
    CONSTRAINT "service_execution_events_pkey" PRIMARY KEY ("service_request_id", "kind"),
    CONSTRAINT "service_execution_events_kind_check" CHECK ("kind" IN ('start', 'end')),
    CONSTRAINT "service_execution_events_location_check" CHECK ("latitude" BETWEEN -90 AND 90 AND "longitude" BETWEEN -180 AND 180)
);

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
