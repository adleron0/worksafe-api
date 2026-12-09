-- Escala única: uma linha por pessoa × OS × dia × turno. A Escala planeja (previsto)
-- e o RDO confirma a mesma linha. Substitui a equipe gravada dentro da OS (team).
CREATE TABLE "Service_Assignment" (
    "id" SERIAL NOT NULL,
    "companyId" INTEGER NOT NULL,
    "orderId" INTEGER NOT NULL,
    "employeeId" INTEGER NOT NULL,
    "date" DATE NOT NULL,
    "shift" VARCHAR(12) NOT NULL DEFAULT 'integral',
    "professionalId" INTEGER,
    "role" VARCHAR(80) NOT NULL DEFAULT '',
    "status" VARCHAR(12) NOT NULL DEFAULT 'previsto',
    "hours" DOUBLE PRECISION,
    "overtime" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "inTime" VARCHAR(5),
    "outTime" VARCHAR(5),
    "leaveReason" VARCHAR(200),
    "reportId" INTEGER,
    "origin" VARCHAR(10) NOT NULL DEFAULT 'escala',
    "createdByUserId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Service_Assignment_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "Service_Assignment_companyId_date_idx" ON "Service_Assignment"("companyId", "date");
CREATE INDEX "Service_Assignment_employeeId_date_idx" ON "Service_Assignment"("employeeId", "date");
CREATE INDEX "Service_Assignment_reportId_idx" ON "Service_Assignment"("reportId");
CREATE UNIQUE INDEX "Service_Assignment_orderId_employeeId_date_shift_key" ON "Service_Assignment"("orderId", "employeeId", "date", "shift");

ALTER TABLE "Service_Assignment" ADD CONSTRAINT "Service_Assignment_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Service_Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Service_Assignment" ADD CONSTRAINT "Service_Assignment_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Hr_Employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- escala:inicio
-- A equipe gravada na OS vira dias da Escala. Quem entrou só pelo login é achado
-- pelo funcionário ligado a ele (ou ganha um cadastro já ligado ao login); o nome
-- solto (sem cadastro) liga ao cadastro de mesmo nome, quando há um só, ou vira um
-- cadastro rápido de terceiro: ninguém some da obra nem perde o acesso à OS.
-- O período é o da pessoa na obra ou o da obra, sem domingo.
CREATE TEMP TABLE escala_membros AS
SELECT so."id" AS "orderId", so."companyId", so."entityId", m.ord, m.v AS m,
       COALESCE(e1."id", e2."id") AS "employeeId",
       CASE WHEN e1."id" IS NULL AND e2."id" IS NULL THEN u."id" END AS "userId",
       COALESCE(NULLIF(LEFT(BTRIM(m.v->>'name'), 160), ''), LEFT(u."name", 160)) AS "name"
FROM "Service_Order" so
CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(so."team"::jsonb) = 'array' THEN so."team"::jsonb ELSE '[]'::jsonb END) WITH ORDINALITY m(v, ord)
LEFT JOIN "Hr_Employee" e1 ON (m.v->>'employeeId') ~ '^[0-9]+$' AND e1."id" = (m.v->>'employeeId')::INTEGER AND e1."companyId" = so."companyId"
LEFT JOIN "Hr_Employee" e2 ON e1."id" IS NULL AND (m.v->>'userId') ~ '^[0-9]+$' AND e2."userId" = (m.v->>'userId')::INTEGER AND e2."companyId" = so."companyId"
LEFT JOIN "User" u ON (m.v->>'userId') ~ '^[0-9]+$' AND u."id" = (m.v->>'userId')::INTEGER AND u."companyId" = so."companyId"
WHERE so."status" <> 'cancelada' AND so."inactiveAt" IS NULL AND (so."startedAt" IS NOT NULL OR so."plannedStart" IS NOT NULL OR (m.v->>'from') IS NOT NULL);

-- login sem cadastro de funcionário: um cadastro ligado ao login
INSERT INTO "Hr_Employee" ("companyId", "entityId", "name", "userId", "notes")
SELECT DISTINCT ON (t."userId") t."companyId", t."entityId", t."name", t."userId", 'Cadastro criado na passagem da equipe da OS para a Escala'
FROM escala_membros t
WHERE t."employeeId" IS NULL AND t."userId" IS NOT NULL AND t."name" IS NOT NULL
ORDER BY t."userId", t."orderId";

UPDATE escala_membros t SET "employeeId" = e."id"
FROM "Hr_Employee" e
WHERE t."employeeId" IS NULL AND t."userId" IS NOT NULL AND e."userId" = t."userId";

UPDATE escala_membros t SET "employeeId" = e.id
FROM (SELECT "companyId", LOWER(BTRIM("name")) AS k, MIN("id") AS id, COUNT(*) AS c FROM "Hr_Employee" WHERE "inactiveAt" IS NULL GROUP BY 1, 2) e
WHERE t."employeeId" IS NULL AND t."name" IS NOT NULL AND e."companyId" = t."companyId" AND e.k = LOWER(t."name") AND e.c = 1;

INSERT INTO "Hr_Employee" ("companyId", "entityId", "name", "contractType", "notes")
SELECT DISTINCT ON (t."companyId", LOWER(t."name")) t."companyId", t."entityId", t."name", 'terceiro', 'Cadastro rápido criado na passagem da equipe da OS para a Escala'
FROM escala_membros t
WHERE t."employeeId" IS NULL AND t."name" IS NOT NULL
ORDER BY t."companyId", LOWER(t."name"), t."orderId";

UPDATE escala_membros t SET "employeeId" = e."id"
FROM "Hr_Employee" e
WHERE t."employeeId" IS NULL AND t."name" IS NOT NULL AND e."companyId" = t."companyId" AND e."contractType" = 'terceiro'
  AND LOWER(e."name") = LOWER(t."name") AND e."notes" = 'Cadastro rápido criado na passagem da equipe da OS para a Escala';

INSERT INTO "Service_Assignment" ("companyId", "orderId", "employeeId", "date", "shift", "professionalId", "role", "status", "origin")
SELECT so."companyId", so."id", t."employeeId", d::date,
       CASE WHEN t.m->>'shift' IN ('manha', 'tarde', 'noite') THEN t.m->>'shift' ELSE 'integral' END,
       COALESCE(p."id", CASE WHEN NULLIF(t.m->>'role', '') IS NULL OR t.m->>'role' = pr."name" THEN pr."id" END),
       LEFT(COALESCE(NULLIF(t.m->>'role', ''), p."name", pr."name", ''), 80), 'previsto', 'escala'
FROM escala_membros t
JOIN "Service_Order" so ON so."id" = t."orderId"
LEFT JOIN "Commercial_Professional" p ON (t.m->>'professionalId') ~ '^[0-9]+$' AND p."id" = (t.m->>'professionalId')::INTEGER AND p."companyId" = so."companyId"
-- sem função na equipe antiga: a função principal do cadastro
LEFT JOIN LATERAL (
  SELECT cp."id", cp."name" FROM "Hr_EmployeeRole" r JOIN "Commercial_Professional" cp ON cp."id" = r."professionalId"
  WHERE r."employeeId" = t."employeeId" ORDER BY r."isPrimary" DESC, r."id" ASC LIMIT 1
) pr ON TRUE
CROSS JOIN LATERAL (
  SELECT COALESCE(NULLIF(t.m->>'from', '')::date, so."startedAt", so."plannedStart") AS s
) st
CROSS JOIN LATERAL (
  SELECT GREATEST(st.s, COALESCE(
    NULLIF(t.m->>'to', '')::date,
    so."finishedAt",
    CASE WHEN so."status" = 'em_execucao' THEN GREATEST(COALESCE(so."plannedEnd", (now() AT TIME ZONE 'America/Sao_Paulo')::date), (now() AT TIME ZONE 'America/Sao_Paulo')::date) ELSE so."plannedEnd" END,
    st.s
  )) AS f
) en
CROSS JOIN LATERAL generate_series(st.s, en.f, interval '1 day') d
WHERE t."employeeId" IS NOT NULL AND st.s IS NOT NULL
  AND EXTRACT(DOW FROM d) <> 0
ON CONFLICT ("orderId", "employeeId", "date", "shift") DO NOTHING;

DROP TABLE escala_membros;
-- escala:fim

-- rdo:inicio
-- Os RDOs já lançados confirmam a Escala: cada pessoa da equipe do dia vira
-- "presente" na linha daquele dia (com as horas), ligada ao RDO. A pessoa que veio
-- só com o nome liga ao cadastro de mesmo nome (quando há um só) ou vira terceiro,
-- como na equipe da OS. Quem não tinha linha no dia ganha uma, criada pelo RDO.
CREATE TEMP TABLE rdo_membros AS
SELECT r."id" AS "reportId", r."companyId", r."orderId", r."date", r."shift", r."createdByUserId", so."entityId", m.ord, m.v AS m,
       e1."id" AS "employeeId", NULLIF(LEFT(BTRIM(m.v->>'name'), 160), '') AS "name"
FROM "Service_DailyReport" r
JOIN "Service_Order" so ON so."id" = r."orderId"
CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(r."crew"::jsonb) = 'array' THEN r."crew"::jsonb ELSE '[]'::jsonb END) WITH ORDINALITY m(v, ord)
LEFT JOIN "Hr_Employee" e1 ON (m.v->>'employeeId') ~ '^[0-9]+$' AND e1."id" = (m.v->>'employeeId')::INTEGER AND e1."companyId" = r."companyId"
WHERE r."inactiveAt" IS NULL AND (e1."id" IS NOT NULL OR NULLIF(BTRIM(m.v->>'name'), '') IS NOT NULL);

UPDATE rdo_membros t SET "employeeId" = e.id
FROM (SELECT "companyId", LOWER(BTRIM("name")) AS k, MIN("id") AS id, COUNT(*) AS c FROM "Hr_Employee" WHERE "inactiveAt" IS NULL GROUP BY 1, 2) e
WHERE t."employeeId" IS NULL AND e."companyId" = t."companyId" AND e.k = LOWER(t."name") AND e.c = 1;

INSERT INTO "Hr_Employee" ("companyId", "entityId", "name", "contractType", "notes")
SELECT DISTINCT ON (t."companyId", LOWER(t."name")) t."companyId", t."entityId", t."name", 'terceiro', 'Cadastro rápido criado na passagem dos RDOs para a Escala'
FROM rdo_membros t
WHERE t."employeeId" IS NULL
ORDER BY t."companyId", LOWER(t."name"), t."reportId";

UPDATE rdo_membros t SET "employeeId" = e."id"
FROM "Hr_Employee" e
WHERE t."employeeId" IS NULL AND e."companyId" = t."companyId" AND e."contractType" = 'terceiro'
  AND LOWER(e."name") = LOWER(t."name") AND e."notes" = 'Cadastro rápido criado na passagem dos RDOs para a Escala';

-- a equipe do RDO passa a apontar para o cadastro
UPDATE "Service_DailyReport" r SET "crew" = (
  SELECT jsonb_agg(CASE WHEN t."employeeId" IS NOT NULL THEN e.v || jsonb_build_object('employeeId', t."employeeId") ELSE e.v END ORDER BY e.ord)
  FROM jsonb_array_elements(r."crew"::jsonb) WITH ORDINALITY e(v, ord)
  LEFT JOIN rdo_membros t ON t."reportId" = r."id" AND t.ord = e.ord
)
WHERE r."id" IN (SELECT "reportId" FROM rdo_membros);

-- o mesmo funcionário duas vezes no mesmo RDO (pelo nome e pelo cadastro): fica a primeira
DELETE FROM rdo_membros a USING rdo_membros b
WHERE a."reportId" = b."reportId" AND a."employeeId" = b."employeeId" AND a.ord > b.ord;

-- a linha da Escala que o RDO confirma: mesma pessoa, obra e dia, parte do dia que
-- cruza (a da mesma parte primeiro); cada linha confirma um RDO só
WITH pick AS (
  SELECT DISTINCT ON (x.aid) x.*
  FROM (
    SELECT DISTINCT ON (t."reportId", t."employeeId") t.*, a."id" AS aid
    FROM rdo_membros t
    JOIN "Service_Assignment" a ON a."orderId" = t."orderId" AND a."employeeId" = t."employeeId" AND a."date" = t."date" AND a."reportId" IS NULL
      AND (a."shift" = t."shift" OR a."shift" = 'integral' OR t."shift" = 'integral')
    ORDER BY t."reportId", t."employeeId", (a."shift" = t."shift") DESC, a."id"
  ) x
  ORDER BY x.aid, x."reportId"
)
UPDATE "Service_Assignment" a SET
  "status" = 'presente',
  "hours" = CASE WHEN (pick.m->>'hours') ~ '^[0-9]+(\.[0-9]+)?$' THEN (pick.m->>'hours')::DOUBLE PRECISION ELSE 0 END,
  "overtime" = CASE WHEN (pick.m->>'overtime') ~ '^[0-9]+(\.[0-9]+)?$' THEN (pick.m->>'overtime')::DOUBLE PRECISION ELSE 0 END,
  "inTime" = NULLIF(pick.m->>'in', ''), "outTime" = NULLIF(pick.m->>'out', ''), "leaveReason" = LEFT(NULLIF(pick.m->>'leaveReason', ''), 200),
  "role" = LEFT(COALESCE(NULLIF(pick.m->>'role', ''), a."role"), 80),
  "professionalId" = CASE WHEN (pick.m->>'professionalId') ~ '^[0-9]+$' AND EXISTS (SELECT 1 FROM "Commercial_Professional" cp WHERE cp."id" = (pick.m->>'professionalId')::INTEGER AND cp."companyId" = pick."companyId") THEN (pick.m->>'professionalId')::INTEGER ELSE a."professionalId" END,
  "reportId" = pick."reportId"
FROM pick
WHERE a."id" = pick.aid;

-- quem trabalhou sem estar na escala daquele dia: a linha nasce do RDO
INSERT INTO "Service_Assignment" ("companyId", "orderId", "employeeId", "date", "shift", "professionalId", "role", "status", "hours", "overtime", "inTime", "outTime", "leaveReason", "reportId", "origin", "createdByUserId")
SELECT t."companyId", t."orderId", t."employeeId", t."date", t."shift",
       CASE WHEN (t.m->>'professionalId') ~ '^[0-9]+$' AND EXISTS (SELECT 1 FROM "Commercial_Professional" cp WHERE cp."id" = (t.m->>'professionalId')::INTEGER AND cp."companyId" = t."companyId") THEN (t.m->>'professionalId')::INTEGER END,
       LEFT(COALESCE(t.m->>'role', ''), 80), 'presente',
       CASE WHEN (t.m->>'hours') ~ '^[0-9]+(\.[0-9]+)?$' THEN (t.m->>'hours')::DOUBLE PRECISION ELSE 0 END,
       CASE WHEN (t.m->>'overtime') ~ '^[0-9]+(\.[0-9]+)?$' THEN (t.m->>'overtime')::DOUBLE PRECISION ELSE 0 END,
       NULLIF(t.m->>'in', ''), NULLIF(t.m->>'out', ''), LEFT(NULLIF(t.m->>'leaveReason', ''), 200), t."reportId", 'rdo', t."createdByUserId"
FROM rdo_membros t
WHERE t."employeeId" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "Service_Assignment" a WHERE a."reportId" = t."reportId" AND a."employeeId" = t."employeeId")
ON CONFLICT ("orderId", "employeeId", "date", "shift") DO NOTHING;

-- dia com RDO fechado: o que a equipe antiga da OS previa e ninguém confirmou sai
-- (a equipe da OS não era um plano por dia; não vira falta)
DELETE FROM "Service_Assignment" a
USING "Service_DailyReport" r
WHERE r."orderId" = a."orderId" AND r."date" = a."date" AND r."status" = 'fechado' AND r."inactiveAt" IS NULL
  AND a."status" = 'previsto' AND a."reportId" IS NULL AND (r."shift" = 'integral' OR r."shift" = a."shift");

DROP TABLE rdo_membros;
-- rdo:fim

-- update_escala: quem escala as pessoas nas obras. Nasce para quem já alterava a OS.
INSERT INTO "Permission" ("name", "description", "group") VALUES
  ('update_escala', 'Escalar pessoas nas obras (a Escala)', 'servicos')
ON CONFLICT ("name") DO NOTHING;

INSERT INTO "ProfilePermission" ("profileId", "permissionId")
SELECT DISTINCT pp."profileId", n."id"
FROM "Permission" o
JOIN "Permission" n ON n."name" = 'update_escala'
JOIN "ProfilePermission" pp ON pp."permissionId" = o."id" AND pp."inactiveAt" IS NULL
WHERE o."name" = 'update_ordens_de_servico'
ON CONFLICT ("profileId", "permissionId") DO NOTHING;

INSERT INTO "UserPermission" ("userId", "permissionId")
SELECT DISTINCT up."userId", n."id"
FROM "Permission" o
JOIN "Permission" n ON n."name" = 'update_escala'
JOIN "UserPermission" up ON up."permissionId" = o."id" AND up."inactiveAt" IS NULL
WHERE o."name" = 'update_ordens_de_servico'
ON CONFLICT ("userId", "permissionId") DO NOTHING;

INSERT INTO "ProfilePermission" ("profileId", "permissionId")
SELECT p."id", n."id" FROM "Profile" p CROSS JOIN (SELECT "id" FROM "Permission" WHERE "name" = 'update_escala') n
WHERE p."name" = 'super'
ON CONFLICT ("profileId", "permissionId") DO NOTHING;
