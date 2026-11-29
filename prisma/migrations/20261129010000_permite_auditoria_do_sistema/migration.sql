-- HSP-PBI-023-TSK-06 #415: a rotina que encerra suspensões vencidas não tem Administrador.
-- actor_id nulo passa a significar "sistema". Só afrouxa a regra: nenhuma linha muda e a FK continua.
ALTER TABLE "audit_logs" ALTER COLUMN "actor_id" DROP NOT NULL;
