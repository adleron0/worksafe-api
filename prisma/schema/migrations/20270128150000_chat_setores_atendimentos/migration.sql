-- Conversas, fase A do plano 02: setores de verdade (com equipe), atendimentos
-- (protocolo) e quem vê o quê pelo setor e pelo atendimento.

CREATE TABLE "Chat_Sector" (
    "id" SERIAL NOT NULL,
    "companyId" INTEGER NOT NULL,
    "key" VARCHAR(40) NOT NULL,
    "name" VARCHAR(60) NOT NULL,
    "color" VARCHAR(20),
    "teamSeesAll" BOOLEAN NOT NULL DEFAULT false,
    "order" INTEGER NOT NULL DEFAULT 0,
    "inactiveAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "Chat_Sector_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Chat_Sector_companyId_key_key" ON "Chat_Sector"("companyId", "key");
CREATE INDEX "Chat_Sector_companyId_inactiveAt_idx" ON "Chat_Sector"("companyId", "inactiveAt");

CREATE TABLE "Chat_SectorMember" (
    "id" SERIAL NOT NULL,
    "sectorId" INTEGER NOT NULL,
    "userId" INTEGER NOT NULL,
    "role" VARCHAR(20) NOT NULL DEFAULT 'atende',
    CONSTRAINT "Chat_SectorMember_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Chat_SectorMember_sectorId_userId_key" ON "Chat_SectorMember"("sectorId", "userId");
CREATE INDEX "Chat_SectorMember_userId_idx" ON "Chat_SectorMember"("userId");
ALTER TABLE "Chat_SectorMember" ADD CONSTRAINT "Chat_SectorMember_sectorId_fkey" FOREIGN KEY ("sectorId") REFERENCES "Chat_Sector"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "Chat_Ticket" (
    "id" SERIAL NOT NULL,
    "companyId" INTEGER NOT NULL,
    "conversationId" INTEGER NOT NULL,
    "sectorId" INTEGER,
    "assignedUserId" INTEGER,
    "status" VARCHAR(20) NOT NULL DEFAULT 'fila',
    "origin" VARCHAR(20) NOT NULL DEFAULT 'entrada',
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "assignedAt" TIMESTAMP(3),
    "firstReplyAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "endedByUserId" INTEGER,
    CONSTRAINT "Chat_Ticket_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "Chat_Ticket_conversationId_startedAt_idx" ON "Chat_Ticket"("conversationId", "startedAt");
CREATE INDEX "Chat_Ticket_sectorId_status_idx" ON "Chat_Ticket"("sectorId", "status");
CREATE INDEX "Chat_Ticket_companyId_startedAt_idx" ON "Chat_Ticket"("companyId", "startedAt");
ALTER TABLE "Chat_Ticket" ADD CONSTRAINT "Chat_Ticket_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Chat_Conversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Chat_Channel" ADD COLUMN "sectorId" INTEGER;
ALTER TABLE "Chat_Conversation" ADD COLUMN "sectorId" INTEGER, ADD COLUMN "ticketId" INTEGER;
ALTER TABLE "Chat_QuickReply" ADD COLUMN "sectorId" INTEGER;

-- Os setores fixos de hoje viram registros em cada empresa que já usa as Conversas
INSERT INTO "Chat_Sector" ("companyId", "key", "name", "order", "updatedAt")
SELECT c.id, v.key, v.name, v.ord, CURRENT_TIMESTAMP
FROM (SELECT DISTINCT "companyId" AS id FROM "Chat_Channel" UNION SELECT DISTINCT "companyId" FROM "Chat_QuickReply") c,
     (VALUES ('comercial', 'Comercial', 1), ('servicos', 'Serviços', 2), ('treinamentos', 'Treinamentos', 3), ('financeiro', 'Financeiro', 4), ('operacao', 'Operação', 5), ('geral', 'Geral', 6)) AS v(key, name, ord);

UPDATE "Chat_Channel" ch SET "sectorId" = s.id
FROM "Chat_Sector" s WHERE s."companyId" = ch."companyId" AND s.key = coalesce(ch.sector, 'geral');

UPDATE "Chat_Conversation" cv SET "sectorId" = s.id
FROM "Chat_Channel" ch, "Chat_Sector" s
WHERE ch.id = cv."channelId" AND s."companyId" = cv."companyId" AND s.key = coalesce(cv.sector, ch.sector, 'geral');

UPDATE "Chat_QuickReply" q SET "sectorId" = s.id
FROM "Chat_Sector" s WHERE s."companyId" = q."companyId" AND s.key = q.sector;

-- Quem estava na equipe de um número passa a estar na equipe do setor dele
INSERT INTO "Chat_SectorMember" ("sectorId", "userId", "role")
SELECT DISTINCT ch."sectorId", m."userId", 'atende'
FROM "Chat_ChannelMember" m JOIN "Chat_Channel" ch ON ch.id = m."channelId"
WHERE ch."sectorId" IS NOT NULL
ON CONFLICT DO NOTHING;

-- Conversas abertas ganham o primeiro atendimento
INSERT INTO "Chat_Ticket" ("companyId", "conversationId", "sectorId", "assignedUserId", "status", "origin", "startedAt", "assignedAt")
SELECT cv."companyId", cv.id, cv."sectorId", cv."assignedUserId",
       CASE WHEN cv."assignedUserId" IS NULL THEN 'fila' ELSE 'atendendo' END, 'entrada',
       coalesce(cv."lastMessageAt", cv."createdAt"), CASE WHEN cv."assignedUserId" IS NULL THEN NULL ELSE coalesce(cv."lastMessageAt", cv."createdAt") END
FROM "Chat_Conversation" cv WHERE cv.status <> 'resolvida';

UPDATE "Chat_Conversation" cv SET "ticketId" = t.id FROM "Chat_Ticket" t WHERE t."conversationId" = cv.id;

ALTER TABLE "Chat_Channel" DROP COLUMN "sector";
ALTER TABLE "Chat_Conversation" DROP COLUMN "sector";
ALTER TABLE "Chat_QuickReply" DROP COLUMN "sector";

CREATE INDEX "Chat_Conversation_sectorId_status_idx" ON "Chat_Conversation"("sectorId", "status");
ALTER TABLE "Chat_Channel" ADD CONSTRAINT "Chat_Channel_sectorId_fkey" FOREIGN KEY ("sectorId") REFERENCES "Chat_Sector"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Chat_Conversation" ADD CONSTRAINT "Chat_Conversation_sectorId_fkey" FOREIGN KEY ("sectorId") REFERENCES "Chat_Sector"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Permissões: a "visão geral" é a de sempre; setores ficam com quem configura os números
UPDATE "Permission" SET "description" = 'Visão geral: ver todas as conversas, de todos os setores e atendentes' WHERE "name" = 'todas_conversas';
UPDATE "Permission" SET "description" = 'Ver e atender as conversas dos setores em que está na equipe' WHERE "name" = 'view_conversas';
UPDATE "Permission" SET "description" = 'Configurar números e setores das Conversas (aceita o termo de risco)' WHERE "name" = 'canais_conversas';
