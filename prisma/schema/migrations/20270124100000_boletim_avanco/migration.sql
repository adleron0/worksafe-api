-- Boletim de medição por avanço (usabilidade 6.2): rascunho pré-gerado, parcelas medidas e % da obra; próxima medição combinada no contrato
ALTER TABLE "Commercial_Measurement" ADD COLUMN "auto" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Commercial_Measurement" ADD COLUMN "installmentIds" INTEGER[] DEFAULT ARRAY[]::INTEGER[];
ALTER TABLE "Commercial_Measurement" ADD COLUMN "workPercent" DECIMAL(7,4);
ALTER TABLE "Commercial_Contract" ADD COLUMN "nextMeasurementAt" DATE;
