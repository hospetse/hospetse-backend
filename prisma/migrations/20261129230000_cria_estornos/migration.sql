-- Estorno integral e parcial com o Stripe (HSP-PBI-075-TSK-02 #590, decisões da #589). Só acrescenta: os únicos DROP são
-- de CHECK, porque o PostgreSQL não altera CHECK no lugar, e os novos aceitam tudo o que os antigos aceitavam.

-- Lançamento do estorno confirmado pelo Stripe: o valor devolvido ao Tutor, um por transação de estorno
ALTER TABLE "financial_entries"
  DROP CONSTRAINT "financial_entries_type_check",
  DROP CONSTRAINT "financial_entries_correction_check",
  ADD CONSTRAINT "financial_entries_type_check" CHECK ("type" IN ('payment', 'correction', 'host_net', 'refund')),
  ADD CONSTRAINT "financial_entries_correction_check" CHECK (
    ("type" = 'payment' AND "original_entry_id" IS NULL)
    OR ("type" = 'correction' AND "original_entry_id" IS NOT NULL AND "reason" IS NOT NULL)
    OR ("type" = 'host_net' AND "original_entry_id" IS NULL AND "status" = 'approved' AND "amount" >= 0)
    OR ("type" = 'refund' AND "original_entry_id" IS NULL AND "status" = 'approved' AND "amount" > 0)
  );

CREATE UNIQUE INDEX "financial_entries_refund_once_idx" ON "financial_entries"("transaction_id") WHERE "type" = 'refund';

-- Solicitação de estorno: o Administrador abre (a partir do suporte ou de uma ocorrência), analisa e aprova; a aprovação
-- pede o refund ao Stripe. Uma por contratação (#589). paid_amount = refund_amount + provider_amount + platform_amount:
-- o que volta ao Tutor, o que fica com o prestador e o que fica com a plataforma.
CREATE TABLE "refund_requests" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "reservation_id" UUID NOT NULL,
    "case" VARCHAR(30) NOT NULL,
    "used_nights" INTEGER,
    "requested_amount" DECIMAL(10,2),
    "reason" VARCHAR(500) NOT NULL,
    "status" VARCHAR(20) NOT NULL DEFAULT 'requested',
    "paid_amount" DECIMAL(10,2) NOT NULL,
    "refund_amount" DECIMAL(10,2) NOT NULL,
    "provider_amount" DECIMAL(10,2) NOT NULL,
    "platform_amount" DECIMAL(10,2) NOT NULL,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decided_by" UUID,
    "decided_at" TIMESTAMPTZ(3),
    "rejection_reason" VARCHAR(500),
    "transaction_id" UUID,
    "failure_code" VARCHAR(100),
    CONSTRAINT "refund_requests_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "refund_requests_case_check" CHECK ("case" IN ('early_cancellation', 'late_cancellation', 'provider_fault', 'service_problem')),
    CONSTRAINT "refund_requests_status_check" CHECK ("status" IN ('requested', 'rejected', 'processing', 'refunded', 'failed')),
    CONSTRAINT "refund_requests_values_check" CHECK ("refund_amount" > 0 AND "provider_amount" >= 0
        AND "paid_amount" = "refund_amount" + "provider_amount" + "platform_amount" AND "refund_amount" <= "paid_amount"),
    CONSTRAINT "refund_requests_used_nights_check" CHECK ("used_nights" IS NULL OR "used_nights" >= 0),
    CONSTRAINT "refund_requests_decision_check" CHECK ("status" = 'requested' OR ("decided_by" IS NOT NULL AND "decided_at" IS NOT NULL)),
    CONSTRAINT "refund_requests_rejected_check" CHECK ("status" <> 'rejected' OR "rejection_reason" IS NOT NULL),
    CONSTRAINT "refund_requests_transaction_check" CHECK ("status" NOT IN ('processing', 'refunded', 'failed') OR "transaction_id" IS NOT NULL)
);

CREATE UNIQUE INDEX "refund_requests_reservation_id_key" ON "refund_requests"("reservation_id");
CREATE UNIQUE INDEX "refund_requests_transaction_id_key" ON "refund_requests"("transaction_id");
CREATE INDEX "refund_requests_status_created_at_idx" ON "refund_requests"("status", "created_at");
CREATE INDEX "refund_requests_created_by_idx" ON "refund_requests"("created_by");
CREATE INDEX "refund_requests_decided_by_idx" ON "refund_requests"("decided_by");

ALTER TABLE "refund_requests" ADD CONSTRAINT "refund_requests_reservation_id_fkey" FOREIGN KEY ("reservation_id") REFERENCES "reservations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "refund_requests" ADD CONSTRAINT "refund_requests_transaction_id_fkey" FOREIGN KEY ("transaction_id") REFERENCES "payment_transactions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "refund_requests" ADD CONSTRAINT "refund_requests_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "refund_requests" ADD CONSTRAINT "refund_requests_decided_by_fkey" FOREIGN KEY ("decided_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
