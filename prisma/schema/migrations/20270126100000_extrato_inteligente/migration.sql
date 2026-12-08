-- Conta a pagar com funcionário como favorecido
ALTER TABLE "Financial_Payable" ADD COLUMN "employeeId" INTEGER;
ALTER TABLE "Financial_Payable" ADD CONSTRAINT "Financial_Payable_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Hr_Employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "Financial_Payable_companyId_employeeId_idx" ON "Financial_Payable"("companyId", "employeeId");

-- Regras aprendidas do extrato
CREATE TABLE "Financial_StatementRule" (
    "id" SERIAL NOT NULL,
    "companyId" INTEGER NOT NULL,
    "key" VARCHAR(120) NOT NULL,
    "direction" VARCHAR(3) NOT NULL,
    "action" VARCHAR(12) NOT NULL DEFAULT 'criar',
    "example" VARCHAR(200),
    "description" VARCHAR(255),
    "chartAccountId" INTEGER,
    "costCenterId" INTEGER,
    "supplierId" INTEGER,
    "customerId" INTEGER,
    "employeeId" INTEGER,
    "otherBankAccountId" INTEGER,
    "source" VARCHAR(10) NOT NULL DEFAULT 'aprendida',
    "hits" INTEGER NOT NULL DEFAULT 0,
    "lastUsedAt" TIMESTAMP(3),
    "createdByUserId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "inactiveAt" TIMESTAMP(3),
    CONSTRAINT "Financial_StatementRule_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Financial_StatementRule_companyId_key_direction_key" ON "Financial_StatementRule"("companyId", "key", "direction");
