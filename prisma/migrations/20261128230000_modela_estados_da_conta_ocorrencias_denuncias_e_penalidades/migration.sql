-- Estados da conta, ocorrências, denúncias, penalidades e auditoria (HSP-PBI-023-TSK-01 #413).
-- Só acrescenta tabelas e colunas. Os únicos DROP são de CHECK, porque o PostgreSQL não altera CHECK no lugar:
-- cada um é recriado logo abaixo, na mesma migration. Nenhuma linha é apagada.

-- 1. Estados da conta (DA-01): ativa, suspensa com prazo, banida e inativa. pending continua: todo USER nasce assim.
-- blocked era o nome antigo da conta banida; as linhas que existirem passam para banned, sem perder o estado.
-- O CHECK antigo sai antes do UPDATE: ele não aceita banned
ALTER TABLE "users" DROP CONSTRAINT "users_status_check";
UPDATE "users" SET "status" = 'banned' WHERE "status" = 'blocked';
ALTER TABLE "users" ADD CONSTRAINT "users_status_check"
  CHECK ("status" IN ('pending', 'active', 'suspended', 'banned', 'inactive'));

-- 2. Ocorrência: o que o Administrador analisa. Nasce de uma denúncia (#581) ou de um incidente do relatório diário
-- (DA-02, HSP-PBI-051). Termina penalizada (#414) ou arquivada com justificativa.
CREATE TABLE "occurrences" (
  "id"               UUID NOT NULL DEFAULT gen_random_uuid(),
  "origin"           VARCHAR(20) NOT NULL,
  "status"           VARCHAR(20) NOT NULL DEFAULT 'open',
  -- O envolvido: quem pode receber a penalidade
  "target_user_id"   UUID NOT NULL,
  -- Contratação relacionada, quando houver (incidente ou denúncia ligada a uma contratação)
  "reservation_id"   UUID,
  "description"      TEXT,
  -- Prazo de análise: 5 dias úteis para denúncia (RN-16)
  "due_at"           TIMESTAMPTZ(3),
  "archive_reason"   TEXT,
  "decided_by"       UUID,
  "decided_at"       TIMESTAMPTZ(3),
  "created_at"       TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "occurrences_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "occurrences_origin_check" CHECK ("origin" IN ('report', 'incident')),
  CONSTRAINT "occurrences_status_check" CHECK ("status" IN ('open', 'penalized', 'archived')),
  -- Arquivar exige justificativa; decidir (penalizar ou arquivar) exige autor e data
  CONSTRAINT "occurrences_archive_reason_check" CHECK ("status" <> 'archived' OR "archive_reason" IS NOT NULL),
  CONSTRAINT "occurrences_decision_check" CHECK ("status" = 'open' OR ("decided_by" IS NOT NULL AND "decided_at" IS NOT NULL)),
  CONSTRAINT "occurrences_target_user_id_fkey" FOREIGN KEY ("target_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "occurrences_reservation_id_fkey" FOREIGN KEY ("reservation_id") REFERENCES "reservations"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "occurrences_decided_by_fkey" FOREIGN KEY ("decided_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
-- Fila do Administrador (#414): por status e origem, das mais antigas para as mais novas
CREATE INDEX "occurrences_status_origin_created_at_idx" ON "occurrences"("status", "origin", "created_at");
CREATE INDEX "occurrences_target_user_id_idx" ON "occurrences"("target_user_id");

-- 3. Denúncia (#581): de um usuário ou de um conteúdo dele. O denunciante nunca sai para o denunciado (RNF-PRI-05).
CREATE TABLE "reports" (
  "id"             UUID NOT NULL DEFAULT gen_random_uuid(),
  "reporter_id"    UUID NOT NULL,
  -- Alvo: o próprio usuário ou um conteúdo (mensagem ou avaliação); target_user_id é sempre o dono do alvo
  "target_type"    VARCHAR(20) NOT NULL,
  "target_id"      UUID NOT NULL,
  "target_user_id" UUID NOT NULL,
  "reason"         VARCHAR(40) NOT NULL,
  "details"        TEXT,
  "occurrence_id"  UUID NOT NULL,
  "created_at"     TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "reports_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "reports_target_type_check" CHECK ("target_type" IN ('user', 'message', 'review')),
  -- Lista fixa de motivos (proposta do #581, [assunção] até a PO fechar a lista)
  CONSTRAINT "reports_reason_check" CHECK ("reason" IN ('inappropriate_behavior', 'animal_abuse', 'fraud', 'inappropriate_content')),
  -- Ninguém denuncia a si mesmo nem o próprio conteúdo
  CONSTRAINT "reports_not_self_check" CHECK ("reporter_id" <> "target_user_id"),
  CONSTRAINT "reports_reporter_id_fkey" FOREIGN KEY ("reporter_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "reports_target_user_id_fkey" FOREIGN KEY ("target_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "reports_occurrence_id_fkey" FOREIGN KEY ("occurrence_id") REFERENCES "occurrences"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
-- O mesmo usuário não denuncia o mesmo item duas vezes
CREATE UNIQUE INDEX "reports_reporter_id_target_type_target_id_key" ON "reports"("reporter_id", "target_type", "target_id");
CREATE INDEX "reports_occurrence_id_idx" ON "reports"("occurrence_id");

-- 4. Penalidade: vigência, fim, ciência, reversão e vínculo com a ocorrência.
-- occurrence_id fica opcional só para as penalidades antigas, aplicadas antes da ocorrência existir.
ALTER TABLE "penalties"
  ADD COLUMN "occurrence_id"   UUID,
  ADD COLUMN "status"          VARCHAR(20) NOT NULL DEFAULT 'active',
  ADD COLUMN "starts_at"       TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN "ends_at"         TIMESTAMPTZ(3),
  ADD COLUMN "acknowledged_at" TIMESTAMPTZ(3),
  ADD COLUMN "reverted_by"     UUID,
  ADD COLUMN "reverted_at"     TIMESTAMPTZ(3),
  ADD COLUMN "revert_reason"   TEXT;
-- Linha antiga: a vigência começa quando ela foi criada
UPDATE "penalties" SET "starts_at" = "created_at";

-- Não existe multa (DA-11). NOT VALID: uma multa antiga, se houver, continua no histórico; nenhuma nova é aceita
ALTER TABLE "penalties" DROP CONSTRAINT "penalties_type_check";
ALTER TABLE "penalties" ADD CONSTRAINT "penalties_type_check"
  CHECK ("type" IN ('warning', 'suspension', 'ban')) NOT VALID;
-- Suspensão sempre tem data de fim (RN-09). NOT VALID pelo mesmo motivo: uma suspensão antiga sem fim continua no
-- histórico (o fim dela é decisão do Administrador), e nenhuma nova é aceita sem a data
ALTER TABLE "penalties" ADD CONSTRAINT "penalties_suspension_end_check"
  CHECK ("type" <> 'suspension' OR "ends_at" IS NOT NULL) NOT VALID;
ALTER TABLE "penalties"
  ADD CONSTRAINT "penalties_status_check" CHECK ("status" IN ('active', 'ended', 'reverted')),
  -- O fim vem depois do início
  ADD CONSTRAINT "penalties_period_check" CHECK ("ends_at" IS NULL OR "ends_at" > "starts_at"),
  -- Revertida guarda quem, quando e por quê (DA-10)
  ADD CONSTRAINT "penalties_revert_check" CHECK ("status" <> 'reverted' OR ("reverted_by" IS NOT NULL AND "reverted_at" IS NOT NULL AND "revert_reason" IS NOT NULL)),
  ADD CONSTRAINT "penalties_occurrence_id_fkey" FOREIGN KEY ("occurrence_id") REFERENCES "occurrences"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "penalties_reverted_by_fkey" FOREIGN KEY ("reverted_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- Fim automático (#415): suspensões vigentes com fim vencido
CREATE INDEX "penalties_status_ends_at_idx" ON "penalties"("status", "ends_at");
CREATE INDEX "penalties_occurrence_id_idx" ON "penalties"("occurrence_id");

-- 5. Auditoria das ações administrativas (RNF-PRI-03): autor, data, ação e motivo. Só inserção, como o financial_entries.
CREATE TABLE "audit_logs" (
  "id"          UUID NOT NULL DEFAULT gen_random_uuid(),
  "actor_id"    UUID NOT NULL,
  "action"      VARCHAR(50) NOT NULL,
  "entity_type" VARCHAR(30) NOT NULL,
  "entity_id"   UUID NOT NULL,
  "reason"      TEXT,
  -- Só ids e valores do que mudou (LGPD): nunca e-mail, CPF ou texto de mensagem
  "data"        JSONB,
  "created_at"  TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "audit_logs_actor_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "audit_logs_entity_type_entity_id_created_at_idx" ON "audit_logs"("entity_type", "entity_id", "created_at");
CREATE INDEX "audit_logs_actor_id_idx" ON "audit_logs"("actor_id");

-- O banco recusa UPDATE e DELETE, inclusive feitos à mão. Corrigir é registrar uma nova ação
CREATE FUNCTION audit_logs_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs é só de inserção';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER audit_logs_no_update BEFORE UPDATE OR DELETE ON "audit_logs"
  FOR EACH ROW EXECUTE FUNCTION audit_logs_append_only();
