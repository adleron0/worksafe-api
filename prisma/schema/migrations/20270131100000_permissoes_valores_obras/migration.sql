-- Permissões de valores e de gestão das Obras (os-planejamento/03, parte 2).
-- Ninguém perde acesso no dia da troca: cada permissão nova nasce para quem já
-- fazia aquilo com a permissão antiga; depois o dono tira de quem não deve ter.
INSERT INTO "Permission" ("name", "description", "group") VALUES
  ('view_custos_obras', 'Ver custos e resultado das obras em R$ (orçado da OS, mão de obra do RDO, compras com preço, custo do estoque)', 'servicos'),
  ('view_resultado_obras', 'Ver o resultado das obras só em % (margens, custo sobre o orçado, semáforo), sem valores', 'servicos'),
  ('concluir_ordens_de_servico', 'Concluir, encerrar e reabrir ordens de serviço (libera faturamento e congela o resultado)', 'servicos'),
  ('conferir_rdo', 'Conferir RDO: devolver para correção e reabrir o RDO de outra pessoa', 'servicos')
ON CONFLICT ("name") DO NOTHING;

-- de -> para: quem tinha a de cima ganha a de baixo (perfil e usuário)
CREATE TEMP TABLE permissao_herda (de TEXT, para TEXT);
INSERT INTO permissao_herda VALUES
  ('view_custos_comercial', 'view_custos_obras'),
  ('view_custos_comercial', 'view_resultado_obras'),
  ('update_ordens_de_servico', 'concluir_ordens_de_servico'),
  ('update_ordens_de_servico', 'conferir_rdo');

INSERT INTO "ProfilePermission" ("profileId", "permissionId")
SELECT DISTINCT pp."profileId", n."id"
FROM permissao_herda h
JOIN "Permission" o ON o."name" = h.de
JOIN "Permission" n ON n."name" = h.para
JOIN "ProfilePermission" pp ON pp."permissionId" = o."id" AND pp."inactiveAt" IS NULL
ON CONFLICT ("profileId", "permissionId") DO NOTHING;

INSERT INTO "UserPermission" ("userId", "permissionId")
SELECT DISTINCT up."userId", n."id"
FROM permissao_herda h
JOIN "Permission" o ON o."name" = h.de
JOIN "Permission" n ON n."name" = h.para
JOIN "UserPermission" up ON up."permissionId" = o."id" AND up."inactiveAt" IS NULL
ON CONFLICT ("userId", "permissionId") DO NOTHING;

DROP TABLE permissao_herda;

-- o super pode tudo
INSERT INTO "ProfilePermission" ("profileId", "permissionId")
SELECT p."id", n."id" FROM "Profile" p
CROSS JOIN (SELECT "id" FROM "Permission" WHERE "name" IN ('view_custos_obras', 'view_resultado_obras', 'concluir_ordens_de_servico', 'conferir_rdo')) n
WHERE p."name" = 'super'
ON CONFLICT ("profileId", "permissionId") DO NOTHING;
