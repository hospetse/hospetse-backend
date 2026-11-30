BEGIN;

ALTER TABLE "occurrences"
  ADD COLUMN "service_request_id" UUID,
  ADD CONSTRAINT "occurrences_service_request_id_fkey"
    FOREIGN KEY ("service_request_id") REFERENCES "service_requests"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  ADD CONSTRAINT "occurrences_single_contract_check"
    CHECK ("reservation_id" IS NULL OR "service_request_id" IS NULL);

CREATE INDEX "occurrences_service_request_id_idx" ON "occurrences"("service_request_id");

ALTER TABLE "reports"
  DROP CONSTRAINT "reports_target_type_check",
  ADD CONSTRAINT "reports_target_type_check"
    CHECK ("target_type" IN ('user', 'message', 'review', 'service_request'));

COMMIT;
