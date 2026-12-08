-- Ocorrências dos bots (registro silencioso para o time técnico)
CREATE TABLE "Ai_Incident" (
    "id" SERIAL NOT NULL,
    "companyId" INTEGER NOT NULL,
    "userId" INTEGER,
    "botId" INTEGER,
    "runId" INTEGER,
    "conversationId" INTEGER,
    "origin" VARCHAR(12) NOT NULL,
    "kind" VARCHAR(20) NOT NULL,
    "tool" VARCHAR(80),
    "model" VARCHAR(80),
    "message" VARCHAR(2000) NOT NULL,
    "details" JSONB,
    "resolvedAt" TIMESTAMP(3),
    "note" VARCHAR(1000),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Ai_Incident_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "Ai_Incident_companyId_createdAt_idx" ON "Ai_Incident"("companyId", "createdAt");
CREATE INDEX "Ai_Incident_resolvedAt_createdAt_idx" ON "Ai_Incident"("resolvedAt", "createdAt");
