-- Conferência do extrato lido pelo assistente contra o próprio PDF: linhas achadas no texto,
-- totais do resumo do banco e se o rascunho pode ser lançado. pdfSha junta as partes do mesmo PDF.
ALTER TABLE "Financial_StatementDraft" ADD COLUMN "pdfCheck" JSONB;
ALTER TABLE "Financial_StatementDraft" ADD COLUMN "pdfSha" VARCHAR(64);
CREATE INDEX "Financial_StatementDraft_bankAccountId_pdfSha_idx" ON "Financial_StatementDraft"("bankAccountId", "pdfSha");

-- Roteiro do extrato (bot do Financeiro): o sistema confere as linhas com o PDF e os totais do resumo
UPDATE "Ai_Bot"
SET "instructions" = replace("instructions", $velho$chame fin_ler_extrato com o saldo anterior e o saldo final do período.$velho$, $novo$chame fin_ler_extrato com o saldo anterior e o saldo final do período e, se o resumo do banco trouxer, o Total de Créditos e o Total de Débitos. O sistema relê o PDF anexado: linha que não existe nele (data e valor) ou soma diferente do resumo travam o lançamento; aí releia e mande só o que está no PDF, nunca complete nem estime linha.$novo$), "updatedAt" = CURRENT_TIMESTAMP
WHERE "key" = 'financeiro' AND strpos("instructions", $velho$chame fin_ler_extrato com o saldo anterior e o saldo final do período.$velho$) > 0;
