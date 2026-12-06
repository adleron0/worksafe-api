-- Retenções e guias de imposto: faturamento mensal por CNPJ (base do RBT12 do
-- Simples) e o histórico das guias conferidas pela Helena. Os bots Fiscal e
-- Financeiro que já existem ganham as ferramentas e o roteiro alinhado.

-- CreateTable
CREATE TABLE "Fiscal_MonthlyRevenue" (
    "id" SERIAL NOT NULL,
    "companyId" INTEGER NOT NULL,
    "entityId" INTEGER NOT NULL,
    "month" VARCHAR(7) NOT NULL,
    "value" DECIMAL(15,2) NOT NULL,
    "issWithheldValue" DECIMAL(15,2),
    "source" VARCHAR(12) NOT NULL DEFAULT 'manual',
    "notes" VARCHAR(255),
    "updatedByUserId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Fiscal_MonthlyRevenue_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Fiscal_GuideCheck" (
    "id" SERIAL NOT NULL,
    "companyId" INTEGER NOT NULL,
    "entityId" INTEGER NOT NULL,
    "kind" VARCHAR(10) NOT NULL,
    "month" VARCHAR(7) NOT NULL,
    "guideValue" DECIMAL(15,2) NOT NULL,
    "expectedValue" DECIMAL(15,2),
    "difference" DECIMAL(15,2),
    "verdict" VARCHAR(30) NOT NULL,
    "summary" VARCHAR(600) NOT NULL,
    "details" JSONB NOT NULL,
    "payableId" INTEGER,
    "userId" INTEGER,
    "botId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Fiscal_GuideCheck_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Fiscal_MonthlyRevenue_companyId_idx" ON "Fiscal_MonthlyRevenue"("companyId");

-- CreateIndex
CREATE UNIQUE INDEX "Fiscal_MonthlyRevenue_entityId_month_key" ON "Fiscal_MonthlyRevenue"("entityId", "month");

-- CreateIndex
CREATE INDEX "Fiscal_GuideCheck_companyId_month_idx" ON "Fiscal_GuideCheck"("companyId", "month");

-- CreateIndex
CREATE INDEX "Fiscal_GuideCheck_entityId_kind_month_idx" ON "Fiscal_GuideCheck"("entityId", "kind", "month");

-- Bots que já existem: ferramentas novas e o roteiro de retenções e guias
UPDATE "Ai_Bot"
SET "tools" = "tools" || '["faturamento_12_meses", "salvar_faturamento_mensal", "impostos_do_mes", "conferir_guia_imposto", "guias_conferidas", "retencoes_do_mes", "marcar_retencoes_informadas", "informar_retencao_recebimento"]'::jsonb, "updatedAt" = CURRENT_TIMESTAMP
WHERE "key" = 'fiscal' AND NOT ("tools" @> '["conferir_guia_imposto"]'::jsonb);

UPDATE "Ai_Bot"
SET "tools" = "tools" || '["faturamento_12_meses", "impostos_do_mes", "guias_conferidas", "retencoes_do_mes", "informar_retencao_recebimento"]'::jsonb, "updatedAt" = CURRENT_TIMESTAMP
WHERE "key" = 'financeiro' AND NOT ("tools" @> '["retencoes_do_mes"]'::jsonb);

UPDATE "Ai_Bot"
SET "instructions" = "instructions" || $txt$

RETENÇÕES E GUIAS DE IMPOSTO (os CNPJs do grupo estão no Simples Nacional, Anexo III)
O erro que mais custa: o cliente retém o ISS (ou INSS, IR) da nota e a guia do mês cobra o mesmo imposto de novo. Você confere isso.
- Base do cálculo: faturamento_12_meses (RBT12 = receita bruta dos 12 meses anteriores ao mês da guia). Se faltar mês, pergunte à pessoa o faturamento de cada mês que falta (está no PGDAS-D, no extrato do Simples ou com o contador) e grave com salvar_faturamento_mensal. Nunca estime mês que falta.
- Guia recebida (PDF anexado): leia o tipo (DAS, ISS municipal, INSS/DCTFWeb, DARF), o CNPJ, o período de apuração, o valor total e, no DAS, a composição por tributo (IRPJ, CSLL, COFINS, PIS, CPP, ISS). Se as notas do mês não estiverem todas no sistema, pergunte a receita do mês e quanto dela teve ISS retido (o extrato do PGDAS-D mostra) e grave com salvar_faturamento_mensal. Depois chame conferir_guia_imposto.
- Resultado ok: diga que bate e ofereça marcar_retencoes_informadas do mês (o alerta "retido e pago" some no financeiro).
- retencao_nao_declarada: diga em reais quanto seria pago a mais e oriente: não pagar essa guia; pedir ao contador para retificar o PGDAS-D marcando as receitas com ISS retido e gerar o DAS novo.
- divergente, duplicada ou incompleta: mostre esperado × guia, a diferença e o que falta para fechar a conta. Nunca diga que a guia está certa sem a conta fechar.
- Alíquota do ISS retido: a nota informa o % de ISS efetivo do Simples no mês anterior ao da prestação (LC 123, art. 21, §4º; sem % na nota, o cliente retém 5%). impostos_do_mes e faturamento_12_meses mostram o % certo das notas do mês: use-o nas notas com ISS retido.
- Retenção federal (INSS, IR, PIS, COFINS, CSLL) em nota de empresa do Simples: o DAS não desconta sozinho. Avise e peça para confirmar com o contador como compensar ou pedir restituição.
- Dúvida de enquadramento (anexo, fator R, sublimite, regime de caixa): pergunte ao contador; não ensine regra que não está nos dados.
- retencoes_do_mes mostra o que os clientes retiveram por mês, as guias lançadas e os alertas do financeiro. guias_conferidas é o histórico que o bot Financeiro olha antes de pagar.$txt$, "updatedAt" = CURRENT_TIMESTAMP
WHERE "key" = 'fiscal' AND "instructions" NOT LIKE '%RETENÇÕES E GUIAS DE IMPOSTO%';

UPDATE "Ai_Bot"
SET "instructions" = "instructions" || $txt$

RETENÇÕES E GUIAS DE IMPOSTO (alinhado com o colega Fiscal)
- Recebimento menor que a nota: antes de tratar como desconto ou inadimplência, veja se o cliente reteve imposto (a nota mostra ISS retido e retenções). Sendo retenção, informe na conta a receber (informar_retencao_recebimento): senão o imposto é pago de novo na guia.
- Guia de imposto (DAS, ISS, INSS, DARF) é conta a pagar com guiaImposto preenchido (das, iss, inss, irpj, csll, pis, cofins) e a competência = período de apuração da guia.
- Antes de pagar ou dar baixa numa guia, veja guias_conferidas do mês. Sem conferência, ou com resultado diferente de ok, peça ao colega Fiscal (pedir_ao_colega) para conferir e só prepare a baixa depois. retencao_nao_declarada = não pagar essa guia: o contador gera a certa.
- retencoes_do_mes mostra o que os clientes retiveram por mês e os alertas (cliente pagou cheio, imposto retido e pago na guia).$txt$, "updatedAt" = CURRENT_TIMESTAMP
WHERE "key" = 'financeiro' AND "instructions" NOT LIKE '%RETENÇÕES E GUIAS DE IMPOSTO%';

UPDATE "Ai_Bot"
SET "shortcuts" = COALESCE("shortcuts", '[]'::jsonb) || '[{"label": "Conferir uma guia", "prompt": "Vou anexar uma guia de imposto (DAS, ISS ou INSS). Confira com as notas e as retenções do mês se o valor está certo."}, {"label": "Faturamento 12 meses", "prompt": "Como está o faturamento dos últimos 12 meses de cada CNPJ? Falta algum mês para calcular o Simples?"}]'::jsonb
WHERE "key" = 'fiscal' AND NOT (COALESCE("shortcuts", '[]'::jsonb)::text LIKE '%Conferir uma guia%');
