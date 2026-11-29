-- Rotina diária da hospedagem (HSP-PBI-050-TSK-01 #539). Só adiciona colunas: nada é apagado nem reescrito.

-- Medicamentos informados na solicitação: quando preenchido, a rotina exige o registro da medicação
ALTER TABLE "reservations" ADD COLUMN "medications" VARCHAR(1000);

-- Autoria do registro e hora da medicação. Nulos nos registros que já existem
ALTER TABLE "pet_activity_logs" ADD COLUMN "author_id" UUID,
ADD COLUMN "administered_at" TIMESTAMPTZ(3);

ALTER TABLE "pet_activity_logs" ADD CONSTRAINT "pet_activity_logs_author_id_fkey" FOREIGN KEY ("author_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
