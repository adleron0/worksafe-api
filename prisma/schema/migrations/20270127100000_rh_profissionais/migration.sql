-- Profissionais (funções) também pelo RH: o mesmo cadastro da base de cálculo,
-- com permissões próprias para quem cuida de pessoas e não vê o Comercial
-- (worksafe/rh-planejamento/05-profissionais-e-ausencias.md, fase 1).
INSERT INTO "Permission" ("name", "description", "group") VALUES
  ('list_profissionais', 'Ver os profissionais (funções) e o salário de cada um', 'rh'),
  ('create_profissionais', 'Cadastrar profissionais (funções)', 'rh'),
  ('update_profissionais', 'Alterar profissionais (funções) e o salário', 'rh'),
  ('inactive_profissionais', 'Inativar profissionais (funções)', 'rh'),
  ('activate_profissionais', 'Reativar profissionais (funções)', 'rh')
ON CONFLICT ("name") DO NOTHING;

-- quem já cuida de pessoas ou da empresa recebe as cinco
INSERT INTO "ProfilePermission" ("profileId", "permissionId")
SELECT p."id", pm."id"
FROM "Profile" p
JOIN "Permission" pm ON pm."name" IN ('list_profissionais', 'create_profissionais', 'update_profissionais', 'inactive_profissionais', 'activate_profissionais')
WHERE p."name" IN ('super', 'admin', 'RH', 'Gestão') AND p."inactiveAt" IS NULL
ON CONFLICT ("profileId", "permissionId") DO NOTHING;
