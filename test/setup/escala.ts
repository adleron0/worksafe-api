import { readFileSync } from 'fs';
import { join } from 'path';
import { testDb } from './db';

/**
 * A conversão da equipe antiga (gravada na OS) em dias da Escala, lida da própria
 * migração: o bloco entre `-- escala:inicio` e `-- escala:fim`.
 */
const SQL = readFileSync(join(__dirname, '../../prisma/schema/migrations/20270127100000_escala_unica/migration.sql'), 'utf8');
const BLOCK = SQL.slice(SQL.indexOf('-- escala:inicio'), SQL.indexOf('-- escala:fim'));
const REPORTS = SQL.slice(SQL.indexOf('-- rdo:inicio'), SQL.indexOf('-- rdo:fim'));
const ORDER_SQL = readFileSync(join(__dirname, '../../prisma/schema/migrations/20270127110000_escala_ordem_rdo/migration.sql'), 'utf8');
const POSITIONS = ORDER_SQL.slice(ORDER_SQL.indexOf('-- ordem:inicio'), ORDER_SQL.indexOf('-- ordem:fim'));
const split = (sql: string) => sql.split(/;\s*\n/).map((statement) => statement.replace(/^\s*--.*$/gm, '').trim()).filter(Boolean);
const statements = (orderId?: number, sundays = false) => BLOCK
  .replace(sundays ? `AND EXTRACT(DOW FROM d) <> 0` : '\u0000', '')
  .replace(`WHERE so."status" <> 'cancelada'`, orderId ? `WHERE so."id" = ${Number(orderId)} AND so."status" <> 'cancelada'` : `WHERE so."status" <> 'cancelada'`)
  .split(/;\s*\n/)
  .map((statement) => statement.replace(/^\s*--.*$/gm, '').trim())
  .filter(Boolean);

/** Roda a conversão da migração (todas as OS, ou uma só). */
export async function runTeamMigration(orderId?: number, sundays = false) {
  // a tabela temporária só existe na conexão que a criou: tudo numa transação
  await testDb().$transaction(async (tx) => {
    for (const statement of statements(orderId, sundays)) await tx.$executeRawUnsafe(statement);
  });
}

/** Roda a passagem dos RDOs já lançados para a Escala (bloco `-- rdo:` da migração). */
export async function runReportMigration() {
  await testDb().$transaction(async (tx) => {
    for (const statement of split(REPORTS + ';\n' + POSITIONS)) await tx.$executeRawUnsafe(statement);
  });
}

/**
 * Monta a Escala de uma OS a partir de uma lista no formato da antiga equipe
 * ({ employeeId | userId | name, professionalId?, role?, shift?, from?, to? }),
 * com a regra da migração: período da pessoa ou da obra. Substitui o que havia.
 * Por padrão inclui o domingo, para o teste não depender do dia da semana.
 * Para testes que precisam de gente escalada sem passar pela Escala.
 */
export async function setTeam(orderId: number, team: Array<Record<string, unknown>>, { sundays = true } = {}) {
  const db = testDb();
  await db.service_Assignment.deleteMany({ where: { orderId } });
  await db.service_Order.update({ where: { id: orderId }, data: { team: team as any } });
  await runTeamMigration(orderId, sundays);
  await db.service_Order.update({ where: { id: orderId }, data: { team: [] } });
}
