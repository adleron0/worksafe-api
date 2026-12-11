import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ALL_PROPOSALS_PERMISSION, proposalsVisibleTo } from 'src/features/commercial/ownership';
import { ALL_ORDERS_PERMISSION, ordersVisibleTo } from 'src/features/operations/service-order.service';
import { PrismaService } from 'src/prisma/prisma.service';

/**
 * Arquivo ligado a um registro (cliente, proposta, ordem de serviço): não fica em
 * pasta. Quem vê o registro vê os arquivos dele; quem pode alterar o registro
 * pode enviar e apagar. Vale o "só as minhas" de propostas e de OS.
 */
export const RECORD_ENTITIES = ['customer', 'proposal', 'service_order', 'stock_item', 'stock_unit', 'payable', 'receivable'] as const;
export type RecordEntity = (typeof RECORD_ENTITIES)[number];
export interface RecordActor { userId: number; companyId: number; permissions: string[] }
export interface RecordAccess {
  entity: RecordEntity; id: number; label: string; customerId: number | null; write: boolean;
  // conta a pagar marcada como guia de imposto: o anexo nasce com a etiqueta "guia_imposto"
  taxKind?: string | null;
  // de onde a conta veio: os arquivos de lá aparecem junto, só para consulta
  related?: Array<{ entity: RecordEntity; id: number }>;
}

/**
 * Anexos das contas a pagar e a receber: levam etiqueta e saem de vez ao excluir
 * (sem lixeira). Nos outros registros não há etiqueta.
 */
export const FINANCIAL_ENTITIES: readonly RecordEntity[] = ['payable', 'receivable'];
export const isFinancialEntity = (entity: unknown) => FINANCIAL_ENTITIES.includes(entity as RecordEntity);
export const FILE_TAGS = ['boleto', 'nota_fiscal', 'recibo', 'comprovante', 'contrato', 'medicao', 'guia_imposto', 'outro'] as const;
export type FileTag = (typeof FILE_TAGS)[number];

/** A etiqueta pedida, se válida; vazio = nenhuma pedida. */
export function tagOf(value: unknown): FileTag | null {
  if (value === undefined || value === null || value === '') return null;
  if (!FILE_TAGS.includes(value as FileTag)) throw new BadRequestException('Etiqueta inválida');
  return value as FileTag;
}

/** A etiqueta sugerida quando ninguém escolheu: XML é nota fiscal, conta de imposto é guia, o resto é "outro". */
export function suggestedTag(fileName: string, mimeType: string, access: Pick<RecordAccess, 'taxKind'>): FileTag {
  if (/\.xml$/i.test(fileName) || /xml/i.test(mimeType)) return 'nota_fiscal';
  if (access.taxKind) return 'guia_imposto';
  return 'outro';
}

const RULES: Record<RecordEntity, { view: string; write: string }> = {
  customer: { view: 'list_clientes', write: 'update_clientes' },
  proposal: { view: 'list_comercial', write: 'update_comercial' },
  service_order: { view: 'list_ordens_de_servico', write: 'update_ordens_de_servico' },
  // estoque: manual, ficha técnica e CA no item; certificado de calibração e laudo na peça
  stock_item: { view: 'list_itens_estoque', write: 'update_itens_estoque' },
  stock_unit: { view: 'list_equipamentos', write: 'update_equipamentos' },
  // financeiro: boleto, nota, recibo, comprovante... de cada conta
  payable: { view: 'list_financeiro', write: 'update_financeiro' },
  receivable: { view: 'list_financeiro', write: 'update_financeiro' },
};

export function recordEntityOf(value: unknown): RecordEntity {
  if (!RECORD_ENTITIES.includes(value as RecordEntity)) throw new BadRequestException('Tipo de registro inválido');
  return value as RecordEntity;
}

/** As propostas e as OS que a pessoa enxerga (o "só as minhas"), como filtro. Nulo = não vê nenhuma daquele tipo. */
export async function visibleRecords(prisma: PrismaService, actor: RecordActor) {
  const can = (permission: string) => actor.permissions.includes(permission);
  return {
    customer: can(RULES.customer.view) ? {} : null,
    proposal: can(RULES.proposal.view) ? proposalsVisibleTo({ userId: actor.userId, companyId: actor.companyId, seesAll: can(ALL_PROPOSALS_PERMISSION) }) : null,
    service_order: can(RULES.service_order.view) ? await ordersVisibleTo(prisma, { userId: actor.userId, companyId: actor.companyId, seesAll: can(ALL_ORDERS_PERMISSION) }) : null,
  };
}

/** O registro, se existe e a pessoa o enxerga; sem acesso responde como se não existisse. */
export async function recordAccess(prisma: PrismaService, actor: RecordActor, entity: RecordEntity, id: number): Promise<RecordAccess> {
  const missing = () => new NotFoundException('Registro não encontrado');
  const can = (permission: string) => actor.permissions.includes(permission);
  if (!Number.isInteger(id) || id <= 0 || !can(RULES[entity].view)) throw missing();
  const write = can(RULES[entity].write);
  if (entity === 'customer') {
    const row = await prisma.customer.findFirst({ where: { id, companyId: actor.companyId }, select: { id: true, name: true } });
    if (!row) throw missing();
    return { entity, id, label: row.name, customerId: row.id, write };
  }
  if (entity === 'proposal') {
    const where = proposalsVisibleTo({ userId: actor.userId, companyId: actor.companyId, seesAll: can(ALL_PROPOSALS_PERMISSION) });
    const row = await prisma.commercial_Proposal.findFirst({ where: { AND: [{ id, companyId: actor.companyId }, where] }, select: { id: true, number: true, title: true, customerId: true } });
    if (!row) throw missing();
    return { entity, id, label: `${row.number} · ${row.title}`, customerId: row.customerId, write };
  }
  if (entity === 'stock_item') {
    const row = await prisma.stock_Item.findFirst({ where: { id, companyId: actor.companyId }, select: { id: true, code: true, name: true } });
    if (!row) throw missing();
    return { entity, id, label: `${row.code} · ${row.name}`, customerId: null, write };
  }
  if (entity === 'stock_unit') {
    const row = await prisma.stock_Unit.findFirst({ where: { id, companyId: actor.companyId }, select: { id: true, tag: true, item: { select: { name: true } } } });
    if (!row) throw missing();
    return { entity, id, label: `${row.tag} · ${row.item.name}`, customerId: null, write };
  }
  if (entity === 'payable') {
    const row = await prisma.financial_Payable.findFirst({ where: { id, companyId: actor.companyId }, select: { id: true, description: true, taxKind: true, serviceOrderId: true } });
    if (!row) throw missing();
    const related = row.serviceOrderId && can(RULES.service_order.view) ? [{ entity: 'service_order' as const, id: row.serviceOrderId }] : [];
    return { entity, id, label: `#${row.id} · ${row.description}`, customerId: null, write, taxKind: row.taxKind, related };
  }
  if (entity === 'receivable') {
    const row = await prisma.financialRecords.findFirst({
      where: { id, companyId: actor.companyId },
      select: { id: true, description: true, customerId: true, contractId: true, customer: { select: { name: true } }, trainee: { select: { name: true } } },
    });
    if (!row) throw missing();
    const contract = row.contractId && can(RULES.proposal.view)
      ? await prisma.commercial_Contract.findFirst({ where: { id: row.contractId, companyId: actor.companyId }, select: { proposalId: true } })
      : null;
    const related = contract ? [{ entity: 'proposal' as const, id: contract.proposalId }] : [];
    const who = row.description || row.customer?.name || row.trainee?.name || 'conta a receber';
    return { entity, id, label: `#${row.id} · ${who}`, customerId: row.customerId, write, related };
  }
  const where = await ordersVisibleTo(prisma, { userId: actor.userId, companyId: actor.companyId, seesAll: can(ALL_ORDERS_PERMISSION) });
  const row = await prisma.service_Order.findFirst({ where: { AND: [{ id, companyId: actor.companyId }, where] }, select: { id: true, number: true, title: true, customerId: true } });
  if (!row) throw missing();
  return { entity, id, label: `${row.number} · ${row.title}`, customerId: row.customerId, write };
}
