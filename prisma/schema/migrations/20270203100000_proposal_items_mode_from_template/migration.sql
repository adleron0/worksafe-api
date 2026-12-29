-- O documento passa a usar o formato da tabela de itens da própria proposta (antes, sem texto
-- próprio, valia o do modelo). Quem está no formato inicial recebe o do modelo que já usava, para
-- nenhuma proposta passar a mostrar ao cliente valores que antes não mostrava. A ordem é a de `templateFor`.
UPDATE "Commercial_Proposal" p
SET "itemsMode" = t."itemsMode"
FROM "Commercial_Proposal" q
CROSS JOIN LATERAL (
  SELECT m."itemsMode" FROM "Commercial_ProposalTemplate" m
  WHERE m."companyId" = q."companyId" AND m."inactiveAt" IS NULL
  ORDER BY COALESCE(m."id" = q."templateId", false) DESC, COALESCE(m."kind" = q."kind", false) DESC, m."isDefault" DESC, m."name" ASC
  LIMIT 1
) t
WHERE p."id" = q."id" AND COALESCE(p."documentBody", '') = '' AND p."itemsMode" = 'detalhado' AND t."itemsMode" <> 'detalhado';
