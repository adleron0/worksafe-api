-- Ausências pela alocação (worksafe/rh-planejamento/05-profissionais-e-ausencias.md, fases 2 a 4):
-- tipos novos no histórico (atestado, licença, folga, falta), anexo e feriados da empresa.

-- AlterTable
ALTER TABLE "Hr_EmployeeEvent" ADD COLUMN "subtype" VARCHAR(30),
ADD COLUMN "fileKey" VARCHAR(300),
ADD COLUMN "fileName" VARCHAR(200),
ADD COLUMN "fileMime" VARCHAR(100),
ADD COLUMN "fileSize" INTEGER;

-- CreateTable
CREATE TABLE "Hr_Holiday" (
    "id" SERIAL NOT NULL,
    "companyId" INTEGER NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "kind" VARCHAR(20) NOT NULL DEFAULT 'municipal',
    "startDate" DATE NOT NULL,
    "endDate" DATE NOT NULL,
    "createdByUserId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "inactiveAt" TIMESTAMP(3),

    CONSTRAINT "Hr_Holiday_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Hr_Holiday_companyId_startDate_endDate_idx" ON "Hr_Holiday"("companyId", "startDate", "endDate");

-- Sobreaviso / plantão: atividade que não ocupa a pessoa, já pronta em cada empresa que usa o RH
INSERT INTO "Hr_ActivityType" ("companyId", "name", "color", "occupies")
SELECT DISTINCT e."companyId", 'Sobreaviso / plantão', '#a16207', false
FROM "Hr_Employee" e
ON CONFLICT ("companyId", "name") DO NOTHING;
