-- Rafael (Comercial): muda a proposta de etapa no funil do CRM (com confirmação no cartão)
UPDATE "Ai_Bot"
SET "tools" = "tools" || '["mover_etapa_proposta"]'::jsonb, "updatedAt" = CURRENT_TIMESTAMP
WHERE "key" = 'comercial' AND NOT ("tools" @> '["mover_etapa_proposta"]'::jsonb);
