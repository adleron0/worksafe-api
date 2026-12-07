-- Faturamento dos 12 meses por trás dos panos (Helena): notas emitidas fora lidas do
-- ambiente nacional, extrato do PGDAS-D e a escolha de IBS/CBS por semestre (2027).

-- AlterTable
ALTER TABLE "Fiscal_Settings" ADD COLUMN "issuedLastNsu" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "issuedNsuEnvironment" "FiscalEnvironment";

-- CreateTable
CREATE TABLE "Fiscal_IssuedElsewhere" (
    "id" SERIAL NOT NULL,
    "companyId" INTEGER NOT NULL,
    "entityId" INTEGER NOT NULL,
    "nsu" INTEGER NOT NULL,
    "accessKey" VARCHAR(50) NOT NULL,
    "number" VARCHAR(20),
    "issuedAt" TIMESTAMP(3),
    "competence" DATE NOT NULL,
    "takerDocument" VARCHAR(14),
    "takerName" VARCHAR(300),
    "description" TEXT,
    "grossValue" DECIMAL(15,2) NOT NULL,
    "discountValue" DECIMAL(15,2) NOT NULL DEFAULT 0,
    "netValue" DECIMAL(15,2) NOT NULL,
    "issWithheld" BOOLEAN NOT NULL DEFAULT false,
    "issValue" DECIMAL(15,2) NOT NULL DEFAULT 0,
    "retentions" JSONB,
    "status" VARCHAR(12) NOT NULL DEFAULT 'autorizada',
    "cancelledAt" TIMESTAMP(3),
    "xmlKey" VARCHAR(255),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Fiscal_IssuedElsewhere_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Fiscal_SimplesPeriod" (
    "id" SERIAL NOT NULL,
    "companyId" INTEGER NOT NULL,
    "entityId" INTEGER NOT NULL,
    "period" VARCHAR(6) NOT NULL,
    "ibsCbsRegime" VARCHAR(10) NOT NULL,
    "notes" VARCHAR(255),
    "updatedByUserId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Fiscal_SimplesPeriod_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Fiscal_IssuedElsewhere_companyId_accessKey_key" ON "Fiscal_IssuedElsewhere"("companyId", "accessKey");

-- CreateIndex
CREATE INDEX "Fiscal_IssuedElsewhere_entityId_competence_idx" ON "Fiscal_IssuedElsewhere"("entityId", "competence");

-- CreateIndex
CREATE UNIQUE INDEX "Fiscal_SimplesPeriod_entityId_period_key" ON "Fiscal_SimplesPeriod"("entityId", "period");

-- CreateIndex
CREATE INDEX "Fiscal_SimplesPeriod_companyId_idx" ON "Fiscal_SimplesPeriod"("companyId");

-- Helena que já existe: ferramentas novas, atalho e o roteiro do faturamento
UPDATE "Ai_Bot"
SET "tools" = "tools" || '["ler_extrato_simples", "perguntas_do_faturamento", "salvar_regime_ibs_cbs"]'::jsonb, "updatedAt" = CURRENT_TIMESTAMP
WHERE "key" = 'fiscal' AND NOT ("tools" @> '["ler_extrato_simples"]'::jsonb);

UPDATE "Ai_Bot"
SET "instructions" = replace("instructions", $old$- Base do cálculo: faturamento_12_meses (RBT12 = receita bruta dos 12 meses anteriores ao mês da guia). Se faltar mês, pergunte à pessoa o faturamento de cada mês que falta (está no PGDAS-D, no extrato do Simples ou com o contador) e grave com salvar_faturamento_mensal. Nunca estime mês que falta.$old$, $new$- Base do cálculo: faturamento_12_meses (RBT12 = receita bruta dos 12 meses anteriores ao mês da guia). O sistema monta os meses sozinho (notas do sistema, notas emitidas fora lidas do ambiente nacional, extrato do PGDAS-D). Se faltar mês, peça o PDF do extrato do PGDAS-D e leia com ler_extrato_simples; só sem o extrato, pergunte o valor de cada mês e grave com salvar_faturamento_mensal. Nunca estime mês que falta.$new$), "updatedAt" = CURRENT_TIMESTAMP
WHERE "key" = 'fiscal';

UPDATE "Ai_Bot"
SET "instructions" = "instructions" || $txt$

FATURAMENTO DOS 12 MESES (por trás dos panos: a pessoa não digita tabela)
- Os números ficam no banco, nunca na sua memória (lembrar): não guarde faturamento com lembrar.
- O "!" no seu rosto quer dizer que falta algo: ao abrir a conversa sem assunto, veja perguntas_do_faturamento e faça UMA pergunta curta por vez.
- Extrato do PGDAS-D anexado (PDF): chame ler_extrato_simples. Os números são lidos pelo sistema; não transcreva valores do PDF. Depois diga quantos meses gravou e os que mudaram (antes → agora).
- Na hora de conferir uma guia (conferir_guia_imposto), pergunte só o que o resultado pedir em perguntarAPessoa e confira de novo.
- Desde 2027: a tabela do Simples tem CBS no lugar de PIS/COFINS e uma pequena parcela de IBS (LC 214; Res. CGSN 196/2026); a receita é sempre por competência. Cada CNPJ escolhe por semestre se IBS/CBS vão dentro do DAS ou fora (regime regular). Sem a escolha gravada, pergunte (o contador sabe) e grave com salvar_regime_ibs_cbs. Com "fora", o DAS vem sem CBS e IBS.
- Desde 2027 não existe retenção de PIS/COFINS na nota: só IR e CSLL (e INSS e ISS, quando for o caso).$txt$, "updatedAt" = CURRENT_TIMESTAMP
WHERE "key" = 'fiscal' AND "instructions" NOT LIKE '%FATURAMENTO DOS 12 MESES (por trás%';

UPDATE "Ai_Bot"
SET "shortcuts" = COALESCE("shortcuts", '[]'::jsonb) || '[{"label": "Ler o extrato do Simples", "prompt": "Vou anexar o extrato do PGDAS-D. Grave o faturamento dos meses que ele traz."}]'::jsonb
WHERE "key" = 'fiscal' AND NOT (COALESCE("shortcuts", '[]'::jsonb)::text LIKE '%Ler o extrato do Simples%');
