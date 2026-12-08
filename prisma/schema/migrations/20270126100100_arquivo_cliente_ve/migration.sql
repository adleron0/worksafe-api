-- Arquivo de proposta que o cliente vê e baixa pela página da proposta (desligado por padrão).
ALTER TABLE "File_Item" ADD COLUMN "clientVisible" BOOLEAN NOT NULL DEFAULT false;
