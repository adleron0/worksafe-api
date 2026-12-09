-- Conversas, plano 02 fases B a F: trilha de entrada, fila com distribuição,
-- bot e horário por setor, metas e alertas, presença.

ALTER TABLE "Chat_Channel" ADD COLUMN "entry" VARCHAR(20) NOT NULL DEFAULT 'direto';
ALTER TABLE "Chat_Channel" ADD COLUMN "flowId" INTEGER;

ALTER TABLE "Chat_Sector" ADD COLUMN "hours" JSONB;
ALTER TABLE "Chat_Sector" ADD COLUMN "botId" INTEGER;
ALTER TABLE "Chat_Sector" ADD COLUMN "botMode" VARCHAR(20) NOT NULL DEFAULT 'desligado';
ALTER TABLE "Chat_Sector" ADD COLUMN "botOutOfHours" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Chat_Sector" ADD COLUMN "distribution" VARCHAR(20) NOT NULL DEFAULT 'manual';
ALTER TABLE "Chat_Sector" ADD COLUMN "maxPerAgent" INTEGER;
ALTER TABLE "Chat_Sector" ADD COLUMN "announcePosition" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Chat_Sector" ADD COLUMN "waitGoalMin" INTEGER;
ALTER TABLE "Chat_Sector" ADD COLUMN "replyGoalMin" INTEGER;
ALTER TABLE "Chat_Sector" ADD COLUMN "lastAssignedUserId" INTEGER;

ALTER TABLE "Chat_Ticket" ADD COLUMN "via" VARCHAR(20);
ALTER TABLE "Chat_Ticket" ADD COLUMN "distributed" VARCHAR(20);
ALTER TABLE "Chat_Ticket" ADD COLUMN "positionSentAt" TIMESTAMP(3);
ALTER TABLE "Chat_Ticket" ADD COLUMN "alertedAt" TIMESTAMP(3);

CREATE TABLE "Chat_Flow" (
    "id" SERIAL NOT NULL,
    "companyId" INTEGER NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "draft" JSONB NOT NULL,
    "published" JSONB,
    "version" INTEGER NOT NULL DEFAULT 0,
    "publishedAt" TIMESTAMP(3),
    "publishedByUserId" INTEGER,
    "inactiveAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "Chat_Flow_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "Chat_Flow_companyId_inactiveAt_idx" ON "Chat_Flow"("companyId", "inactiveAt");

CREATE TABLE "Chat_FlowSession" (
    "id" SERIAL NOT NULL,
    "companyId" INTEGER NOT NULL,
    "flowId" INTEGER NOT NULL,
    "version" INTEGER NOT NULL,
    "conversationId" INTEGER NOT NULL,
    "state" JSONB NOT NULL,
    "status" VARCHAR(20) NOT NULL DEFAULT 'ativa',
    "outcome" VARCHAR(20),
    "via" VARCHAR(20),
    "sectorId" INTEGER,
    "lastInboundId" INTEGER,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endedAt" TIMESTAMP(3),
    CONSTRAINT "Chat_FlowSession_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "Chat_FlowSession_conversationId_status_idx" ON "Chat_FlowSession"("conversationId", "status");
CREATE INDEX "Chat_FlowSession_status_expiresAt_idx" ON "Chat_FlowSession"("status", "expiresAt");
CREATE INDEX "Chat_FlowSession_companyId_startedAt_idx" ON "Chat_FlowSession"("companyId", "startedAt");

CREATE TABLE "Chat_Presence" (
    "userId" INTEGER NOT NULL,
    "companyId" INTEGER NOT NULL,
    "available" BOOLEAN NOT NULL DEFAULT true,
    "lastSeenAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "Chat_Presence_pkey" PRIMARY KEY ("userId")
);
CREATE INDEX "Chat_Presence_companyId_idx" ON "Chat_Presence"("companyId");
