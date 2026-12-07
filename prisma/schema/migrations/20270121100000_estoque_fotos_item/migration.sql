-- Galeria de fotos do item do estoque (até 6). A primeira continua copiada em
-- "Stock_Item"."photoUrl", que a loja do site e as listas já usam.
CREATE TABLE "Stock_ItemPhoto" (
    "id" SERIAL NOT NULL,
    "companyId" INTEGER NOT NULL,
    "itemId" INTEGER NOT NULL,
    "url" VARCHAR(500) NOT NULL,
    "position" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Stock_ItemPhoto_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "Stock_ItemPhoto_itemId_position_idx" ON "Stock_ItemPhoto"("itemId", "position");

ALTER TABLE "Stock_ItemPhoto" ADD CONSTRAINT "Stock_ItemPhoto_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Stock_Item"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- a foto que já existia vira a primeira da galeria
INSERT INTO "Stock_ItemPhoto" ("companyId", "itemId", "url", "position")
SELECT "companyId", "id", "photoUrl", 0 FROM "Stock_Item" WHERE "photoUrl" IS NOT NULL AND "photoUrl" <> '';
