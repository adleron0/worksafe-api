-- Parcela faturada antes da condição combinada (adiantada), com o motivo
ALTER TABLE "Commercial_ContractInstallment" ADD COLUMN "billedEarly" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Commercial_ContractInstallment" ADD COLUMN "billedEarlyReason" VARCHAR(255);
