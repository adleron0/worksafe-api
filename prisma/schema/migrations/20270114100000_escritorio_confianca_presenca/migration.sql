-- Escritório dos bots: confiança gradual e presença

ALTER TABLE "Ai_ToolCall" ADD COLUMN "autoApproved" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Ai_ToolCall" ADD COLUMN "trustRuleId" INTEGER;

CREATE TABLE "Ai_TrustRule" (
    "id" SERIAL NOT NULL,
    "companyId" INTEGER NOT NULL,
    "botId" INTEGER NOT NULL,
    "tool" VARCHAR(80) NOT NULL,
    "mode" VARCHAR(8) NOT NULL DEFAULT 'auto',
    "maxAmount" DECIMAL(14,2),
    "maxPerDay" INTEGER,
    "createdById" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "inactiveAt" TIMESTAMP(3),

    CONSTRAINT "Ai_TrustRule_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "Ai_TrustRule_companyId_botId_tool_idx" ON "Ai_TrustRule"("companyId", "botId", "tool");

ALTER TABLE "User" ADD COLUMN "presenceHidden" BOOLEAN NOT NULL DEFAULT false;
