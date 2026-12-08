-- CRM: etapas do funil de propostas, com aprovação opcional. A situação da
-- proposta (enviada, visualizada, aceita...) continua automática e separada.
CREATE TABLE "Commercial_Stage" (
    "id" SERIAL NOT NULL,
    "companyId" INTEGER NOT NULL,
    "name" VARCHAR(60) NOT NULL,
    "color" VARCHAR(9) NOT NULL DEFAULT '#64748b',
    "order" INTEGER NOT NULL DEFAULT 0,
    "requiresApproval" BOOLEAN NOT NULL DEFAULT false,
    "approverIds" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "inactiveAt" TIMESTAMP(3),

    CONSTRAINT "Commercial_Stage_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "Commercial_Stage_companyId_order_idx" ON "Commercial_Stage"("companyId", "order");

ALTER TABLE "Commercial_Proposal"
  ADD COLUMN "stageId" INTEGER,
  ADD COLUMN "stageApproval" VARCHAR(20),
  ADD COLUMN "stagePreviousId" INTEGER,
  ADD COLUMN "stageMovedAt" TIMESTAMP(3),
  ADD COLUMN "stageMovedByUserId" INTEGER,
  ADD COLUMN "stageApprovedAt" TIMESTAMP(3),
  ADD COLUMN "stageApprovedByUserId" INTEGER;
ALTER TABLE "Commercial_Proposal" ADD CONSTRAINT "Commercial_Proposal_stageId_fkey" FOREIGN KEY ("stageId") REFERENCES "Commercial_Stage"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "Commercial_Proposal_companyId_stageId_idx" ON "Commercial_Proposal"("companyId", "stageId");

-- Etapas de partida para cada empresa (ajustáveis em Comercial → Etapas do funil).
-- "Aprovação interna" pede aprovação de quem tem a permissão de aprovar etapas.
INSERT INTO "Commercial_Stage" ("companyId", "name", "color", "order", "requiresApproval")
SELECT c."id", d."name", d."color", d."order", d."approval"
FROM "Company" c
CROSS JOIN (VALUES
  ('Levantamento', '#94a3b8', 0, false),
  ('Orçamento', '#3b82f6', 1, false),
  ('Aprovação interna', '#f59e0b', 2, true),
  ('Negociação', '#8b5cf6', 3, false),
  ('Fechamento', '#22c55e', 4, false)
) AS d("name", "color", "order", "approval")
WHERE NOT EXISTS (SELECT 1 FROM "Commercial_Stage" s WHERE s."companyId" = c."id");

-- Permissões: criar e editar as etapas; aprovar a passagem por etapa com aprovação (só no perfil super)
INSERT INTO "Permission" ("name", "description", "group") VALUES
  ('manage_etapas_comercial', 'Criar e editar as etapas do funil de propostas (CRM)', 'comercial'),
  ('approve_etapas_comercial', 'Aprovar propostas nas etapas do funil que pedem aprovação', 'comercial')
ON CONFLICT ("name") DO NOTHING;
INSERT INTO "ProfilePermission" ("profileId", "permissionId")
SELECT p."id", n."id"
FROM "Profile" p
CROSS JOIN (SELECT "id" FROM "Permission" WHERE "name" IN ('manage_etapas_comercial', 'approve_etapas_comercial')) n
WHERE p."name" = 'super'
ON CONFLICT ("profileId", "permissionId") DO NOTHING;
