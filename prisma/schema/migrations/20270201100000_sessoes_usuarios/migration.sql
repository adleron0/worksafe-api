-- Sessões dos usuários: de onde entrou, por qual aparelho e quando mexeu pela última vez
ALTER TABLE "Session" ADD COLUMN "ip" VARCHAR(64);
ALTER TABLE "Session" ADD COLUMN "userAgent" VARCHAR(512);
ALTER TABLE "Session" ADD COLUMN "method" VARCHAR(20);
ALTER TABLE "Session" ADD COLUMN "lastSeenAt" TIMESTAMP(3);
CREATE INDEX "Session_userId_createdAt_idx" ON "Session"("userId", "createdAt");

-- última vez que o usuário fez qualquer coisa no sistema
ALTER TABLE "User" ADD COLUMN "lastSeenAt" TIMESTAMP(3);

-- antes desta versão, o melhor que se sabe é o último login
UPDATE "User" u SET "lastSeenAt" = s.last
FROM (SELECT "userId", MAX("createdAt") AS last FROM "Session" GROUP BY "userId") s
WHERE s."userId" = u."id";

INSERT INTO "Permission" ("name", "description", "group")
SELECT 'sessoes_user', 'Ver as sessões dos usuários (aparelho, IP, última atividade) e encerrar uma sessão', 'user'
WHERE NOT EXISTS (SELECT 1 FROM "Permission" WHERE "name" = 'sessoes_user');
INSERT INTO "ProfilePermission" ("profileId", "permissionId")
SELECT p."id", perm."id" FROM "Profile" p, "Permission" perm
WHERE p."name" IN ('super', 'admin') AND perm."name" = 'sessoes_user'
AND NOT EXISTS (SELECT 1 FROM "ProfilePermission" pp WHERE pp."profileId" = p."id" AND pp."permissionId" = perm."id");
