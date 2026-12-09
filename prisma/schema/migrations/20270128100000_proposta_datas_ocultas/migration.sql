-- Proposta: datas que o vendedor escolhe esconder do cliente no documento
-- (validade, prazo, vencimentos). A expiração continua valendo por dentro.
ALTER TABLE "Commercial_Proposal" ADD COLUMN "hiddenDates" TEXT[] DEFAULT ARRAY[]::TEXT[];
