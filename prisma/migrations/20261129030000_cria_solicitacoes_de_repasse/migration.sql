-- Saldo e repasse manual ao prestador (HSP-PBI-074-TSK-02 #586). Só acrescenta: nenhuma coluna ou linha é apagada.

-- Último destino informado pelo prestador (PIX ou conta para TED), reaproveitado na próxima solicitação
ALTER TABLE "providers" ADD COLUMN "payout_destination" JSONB;

-- Solicitação de repasse: o prestador pede, o Administrador transfere fora do sistema e registra (#585).
-- O valor solicitado sai do saldo disponível em qualquer estado: com falha, fica reservado até o Administrador tratar
-- o caso e registrar o pagamento (DA-12, RF-FIN-04).
CREATE TABLE "payout_requests" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "provider_id" UUID NOT NULL,
    "amount" DECIMAL(10,2) NOT NULL,
    "fee" DECIMAL(10,2) NOT NULL,
    "net_amount" DECIMAL(10,2) NOT NULL,
    "method" VARCHAR(10) NOT NULL,
    "destination" JSONB NOT NULL,
    "status" VARCHAR(20) NOT NULL DEFAULT 'requested',
    "idempotency_key" VARCHAR(100) NOT NULL,
    "requested_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processed_by" UUID,
    "processed_at" TIMESTAMPTZ(3),
    "paid_amount" DECIMAL(10,2),
    "paid_at" TIMESTAMPTZ(3),
    "paid_method" VARCHAR(10),
    "transfer_id" VARCHAR(100),
    "receipt_key" VARCHAR(255),
    "failure_reason" VARCHAR(500),
    CONSTRAINT "payout_requests_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "payout_requests_method_check" CHECK ("method" IN ('pix', 'ted')),
    CONSTRAINT "payout_requests_status_check" CHECK ("status" IN ('requested', 'paid', 'failed')),
    CONSTRAINT "payout_requests_values_check" CHECK ("amount" > 0 AND "fee" >= 0 AND "net_amount" > 0 AND "net_amount" = "amount" - "fee"),
    CONSTRAINT "payout_requests_processed_check" CHECK ("status" = 'requested' OR ("processed_by" IS NOT NULL AND "processed_at" IS NOT NULL)),
    CONSTRAINT "payout_requests_paid_check" CHECK ("status" <> 'paid' OR ("paid_amount" IS NOT NULL AND "paid_at" IS NOT NULL
        AND "paid_method" IN ('pix', 'ted') AND "transfer_id" IS NOT NULL AND "receipt_key" IS NOT NULL)),
    CONSTRAINT "payout_requests_failed_check" CHECK ("status" <> 'failed' OR "failure_reason" IS NOT NULL)
);

CREATE UNIQUE INDEX "payout_requests_provider_id_idempotency_key_key" ON "payout_requests"("provider_id", "idempotency_key");
CREATE INDEX "payout_requests_provider_id_requested_at_idx" ON "payout_requests"("provider_id", "requested_at");
CREATE INDEX "payout_requests_status_requested_at_idx" ON "payout_requests"("status", "requested_at");
CREATE INDEX "payout_requests_processed_by_idx" ON "payout_requests"("processed_by");

ALTER TABLE "payout_requests" ADD CONSTRAINT "payout_requests_provider_id_fkey" FOREIGN KEY ("provider_id") REFERENCES "providers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "payout_requests" ADD CONSTRAINT "payout_requests_processed_by_fkey" FOREIGN KEY ("processed_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
