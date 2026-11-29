BEGIN;

CREATE TABLE "service_requests" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tutor_id" UUID NOT NULL,
    "pet_id" UUID NOT NULL,
    "service_id" UUID NOT NULL,
    "status" VARCHAR(20) NOT NULL DEFAULT 'requested',
    "starts_at" TIMESTAMPTZ(3) NOT NULL,
    "ends_at" TIMESTAMPTZ(3) NOT NULL,
    "total_value" DECIMAL(10,2) NOT NULL,
    "service_address" JSONB NOT NULL,
    "tutor_absent" BOOLEAN NOT NULL DEFAULT false,
    "access_instructions" TEXT,
    "medications" JSONB NOT NULL DEFAULT '[]',
    "idempotency_key" VARCHAR(100) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "service_requests_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "service_requests_period_check" CHECK ("ends_at" > "starts_at"),
    CONSTRAINT "service_requests_total_value_check" CHECK ("total_value" >= 0),
    CONSTRAINT "service_requests_address_check" CHECK (jsonb_typeof("service_address") = 'object'),
    CONSTRAINT "service_requests_medications_check" CHECK (jsonb_typeof("medications") = 'array'),
    CONSTRAINT "service_requests_access_check" CHECK (
        NOT "tutor_absent" OR NULLIF(btrim("access_instructions"), '') IS NOT NULL
    ),
    CONSTRAINT "service_requests_tutor_id_fkey" FOREIGN KEY ("tutor_id") REFERENCES "tutors"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "service_requests_pet_id_fkey" FOREIGN KEY ("pet_id") REFERENCES "pets"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "service_requests_service_id_fkey" FOREIGN KEY ("service_id") REFERENCES "services"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "service_requests_tutor_id_idempotency_key_key" ON "service_requests"("tutor_id", "idempotency_key");
CREATE INDEX "service_requests_service_id_starts_at_idx" ON "service_requests"("service_id", "starts_at");
CREATE INDEX "service_requests_pet_id_starts_at_idx" ON "service_requests"("pet_id", "starts_at");

COMMIT;
