-- Bot Fiscal (Helena): notas emitidas, notas recebidas e o pacote do contador.
-- O bot nasce sozinho (ensureDefaults); aqui fica a permissão de conversar com
-- ele, dada ao perfil super, e o Bot de Gestão passa a conhecer a colega nova.
INSERT INTO "Permission" ("name", "description", "group") VALUES
  ('usar_bot_fiscal', 'Conversar com o Bot Fiscal (notas fiscais emitidas e recebidas, pacote do contador)', 'bots')
ON CONFLICT ("name") DO NOTHING;

INSERT INTO "ProfilePermission" ("profileId", "permissionId")
SELECT p."id", pm."id"
FROM "Profile" p
JOIN "Permission" pm ON pm."name" = 'usar_bot_fiscal'
WHERE p."name" = 'super' AND p."inactiveAt" IS NULL
ON CONFLICT ("profileId", "permissionId") DO NOTHING;

UPDATE "Ai_Bot"
SET "instructions" = replace("instructions", 'Suprimentos, Treinamentos, Marketing, Financeiro).', 'Suprimentos, Treinamentos, Marketing, Financeiro, Fiscal).'),
    "updatedAt" = CURRENT_TIMESTAMP
WHERE "key" = 'gestao' AND "instructions" NOT LIKE '%Financeiro, Fiscal)%';

UPDATE "Ai_Bot"
SET "tools" = "tools" || '["situacao_fiscal", "pacote_do_contador"]'::jsonb
WHERE "key" = 'gestao' AND NOT ("tools" @> '["situacao_fiscal"]'::jsonb);
