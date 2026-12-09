-- Escala única, fase 4: a equipe do RDO deixa de ser gravada no próprio RDO (coluna "crew",
-- que fica só para leitura) e passa a existir só na Escala. A posição guarda a ordem em que
-- o encarregado lançou a equipe.
ALTER TABLE "Service_Assignment" ADD COLUMN "reportPosition" INTEGER;

-- ordem:inicio
UPDATE "Service_Assignment" a
SET "reportPosition" = m.ord
FROM (
  SELECT r."id" AS "reportId", (e.m->>'employeeId')::int AS "employeeId", MIN(e.ord)::int AS ord
  FROM "Service_DailyReport" r
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(r."crew"::jsonb) = 'array' THEN r."crew"::jsonb ELSE '[]'::jsonb END) WITH ORDINALITY AS e(m, ord)
  WHERE (e.m->>'employeeId') ~ '^[0-9]+$'
  GROUP BY r."id", (e.m->>'employeeId')::int
) m
WHERE a."reportId" = m."reportId" AND a."employeeId" = m."employeeId" AND a."status" = 'presente';
-- ordem:fim
