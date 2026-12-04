-- Serviço fiscal emitido por vários CNPJs do grupo (vazio = todos)
ALTER TABLE "Fiscal_ServiceCode" ADD COLUMN "entityIds" INTEGER[] DEFAULT ARRAY[]::INTEGER[];
UPDATE "Fiscal_ServiceCode" SET "entityIds" = ARRAY["entityId"] WHERE "entityId" IS NOT NULL;
UPDATE "Fiscal_ServiceCode" SET "entityId" = NULL WHERE "entityId" IS NOT NULL;

-- Padrões da nota por serviço fiscal (ISS retido, retenções e observações)
ALTER TABLE "Fiscal_ServiceCode" ADD COLUMN "defaults" JSONB;
