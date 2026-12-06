-- A NFS-e não vai mais por e-mail sozinha ao ser autorizada: o envio é sempre
-- escolha de quem está na tela. O campo fica, desligado, só para não quebrar nada.
ALTER TABLE "Fiscal_Settings" ALTER COLUMN "autoSendEmail" SET DEFAULT false;
UPDATE "Fiscal_Settings" SET "autoSendEmail" = false WHERE "autoSendEmail" = true;
